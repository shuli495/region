import { createHash } from 'node:crypto';
import type { Pool } from 'mysql2/promise';

export const QUOTA_SCHEMA = [
    `CREATE TABLE IF NOT EXISTS region_overseas_budget (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, account CHAR(64) NOT NULL,
        kind VARCHAR(16) NOT NULL, amount BIGINT UNSIGNED NOT NULL,
        created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
        KEY budget_idx(account,kind,created_at)
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS region_overseas_balance (
        account CHAR(64) PRIMARY KEY, spent BIGINT UNSIGNED NOT NULL DEFAULT 0
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS region_overseas_limit (
        account CHAR(64) PRIMARY KEY, blocked_until DATETIME(3) NOT NULL
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS region_overseas_lookup (
        cache_key CHAR(64) PRIMARY KEY, payload LONGTEXT NOT NULL CHECK (JSON_VALID(payload)), expires_at DATETIME NOT NULL
    ) ENGINE=InnoDB`,
];
export const digest = (value: unknown) =>
    createHash('sha256')
        .update(
            JSON.stringify(value, (_, v) =>
                v && typeof v === 'object' && !Array.isArray(v)
                    ? Object.fromEntries(
                          Object.keys(v)
                              .sort()
                              .map((k) => [k, v[k]]),
                      )
                    : v,
            ),
        )
        .digest('hex');
export function numberSetting(name: string, fallback: number | null) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0)
        throw new Error(`${name} 必须是非负整数`);
    return n;
}
export function apiSettings() {
    const endpoint =
        process.env.GEONAMES_API_URL || 'https://secure.geonames.org/';
    if (new URL(endpoint).protocol !== 'https:')
        throw new Error('GeoNames API 地址必须使用 HTTPS');
    const expires = process.env.GEONAMES_CREDITS_EXPIRES_AT;
    if (expires && !Number.isFinite(Date.parse(expires)))
        throw new Error('GeoNames 额度到期日期错误');
    return {
        endpoint,
        username: process.env.GEONAMES_USERNAME || '',
        hourly: numberSetting('GEONAMES_CREDITS_PER_HOUR', 1000),
        daily: numberSetting('GEONAMES_CREDITS_PER_DAY', 10000),
        weekly: numberSetting('GEONAMES_CREDITS_PER_WEEK', null),
        total: numberSetting('GEONAMES_TOTAL_CREDITS', null),
        reserve: numberSetting('GEONAMES_CREDITS_RESERVE', 0),
        expires_at: expires || null,
        pool: process.env.GEONAMES_CREDIT_POOL || 'default',
    };
}

/** A durable reservation is charged conservatively even if the process dies mid-request. */
export class OverseasQuota {
    constructor(
        private pool: Pool,
        private fetcher: typeof fetch = fetch,
    ) {}
    private account(kind: string) {
        const s = apiSettings();
        return digest(
            kind === 'download'
                ? 'overseas-download'
                : ['geonames', s.username, s.pool],
        );
    }
    async remaining(kind: 'api' | 'download', db: any = this.pool) {
        const account = this.account(kind),
            s = apiSettings();
        const [[blocked]]: any = await db.execute(
            'SELECT blocked_until>UTC_TIMESTAMP(3) AS blocked FROM region_overseas_limit WHERE account=?',
            [account],
        );
        if (
            Number(blocked?.blocked) === 1 ||
            (kind === 'api' &&
                s.expires_at &&
                Date.now() >= Date.parse(s.expires_at))
        )
            return 0;
        const [[used]]: any = await db.execute(
            `SELECT COALESCE((SELECT spent FROM region_overseas_balance WHERE account=?),0) AS total,
            COALESCE(SUM(IF(created_at>CURRENT_TIMESTAMP(3)-INTERVAL 1 HOUR,amount,0)),0) AS hourly,
            COALESCE(SUM(IF(created_at>CURRENT_TIMESTAMP(3)-INTERVAL 1 DAY,amount,0)),0) AS daily,
            COALESCE(SUM(amount),0) AS weekly
            FROM region_overseas_budget WHERE account=? AND kind=? AND created_at>CURRENT_TIMESTAMP(3)-INTERVAL 7 DAY`,
            [account, account, kind],
        );
        // Rolling windows are conservative when a provider uses calendar resets.
        const windows =
            kind === 'download'
                ? [
                      [
                          numberSetting(
                              'OVERSEAS_DOWNLOAD_BYTES_PER_DAY',
                              4 * 1024 ** 3,
                          ),
                          used.daily,
                      ],
                  ]
                : [
                      [s.hourly, used.hourly],
                      [s.daily, used.daily],
                      [s.weekly, used.weekly],
                      [s.total, used.total],
                  ];
        return Math.max(
            0,
            Math.min(
                ...windows
                    .filter(([limit]) => limit !== null)
                    .map(([limit, value]) => Number(limit) - Number(value)),
            ) - (kind === 'api' ? s.reserve! : 0),
        );
    }
    async reserve(kind: 'api' | 'download', amount?: number) {
        const db = await this.pool.getConnection(),
            account = this.account(kind);
        const lockName = 'region-budget-' + account.slice(0, 30);
        let locked = false;
        try {
            const [[lock]]: any = await db.execute(
                'SELECT GET_LOCK(?,0) AS acquired',
                [lockName],
            );
            if (Number(lock.acquired) !== 1) return null;
            locked = true;
            const available = await this.remaining(kind, db);
            const cost = amount ?? available;
            if (cost < 1 || available < cost) return null;
            await db.beginTransaction();
            const [result]: any = await db.execute(
                'INSERT INTO region_overseas_budget(account,kind,amount) VALUES(?,?,?)',
                [account, kind, cost],
            );
            if (kind === 'api')
                await db.execute(
                    'INSERT INTO region_overseas_balance(account,spent) VALUES(?,?) ON DUPLICATE KEY UPDATE spent=spent+VALUES(spent)',
                    [account, cost],
                );
            await db.commit();
            return { id: Number(result.insertId), amount: cost };
        } catch (error) {
            await db.rollback();
            throw error;
        } finally {
            try {
                if (locked)
                    await db.execute('SELECT RELEASE_LOCK(?)', [lockName]);
            } finally {
                db.release();
            }
        }
    }
    async settleDownload(id: number, used: number, reserved: number) {
        if (!Number.isSafeInteger(used) || used < 0 || used > reserved) return;
        await this.pool.execute(
            "UPDATE region_overseas_budget SET amount=? WHERE id=? AND kind='download' AND amount=? AND account=?",
            [used, id, reserved, this.account('download')],
        );
    }
    async lookup(id: string): Promise<any | null> {
        if (!/^\d+$/.test(id)) throw new Error('GeoNames ID 错误');
        const settings = apiSettings();
        if (!settings.username) return null;
        const cacheKey = digest([this.account('api'), id]);
        const cached = await this.cachedLookup(id);
        if (cached !== undefined) return cached;
        if (!(await this.reserve('api', 1))) return null; // getJSON costs one credit.
        const url = new URL(
            'getJSON',
            settings.endpoint.endsWith('/')
                ? settings.endpoint
                : settings.endpoint + '/',
        );
        url.searchParams.set('username', settings.username);
        url.searchParams.set('geonameId', id);
        url.searchParams.set('style', 'FULL');
        if (process.env.GEONAMES_API_TOKEN)
            url.searchParams.set('token', process.env.GEONAMES_API_TOKEN);
        const response = await this.fetcher(url, {
            signal: AbortSignal.timeout(20000),
        });
        const body = await response.json();
        const error = Number(body.status?.value);
        if (response.status === 429 || [18, 19, 20].includes(error)) {
            const hours = error === 18 ? 24 : error === 20 ? 168 : 1;
            await this.pool.execute(
                `INSERT INTO region_overseas_limit(account,blocked_until) VALUES(?,UTC_TIMESTAMP(3)+INTERVAL ${hours} HOUR) ON DUPLICATE KEY UPDATE blocked_until=GREATEST(blocked_until,VALUES(blocked_until))`,
                [this.account('api')],
            );
            return null;
        }
        if (error !== 11 && (!response.ok || error))
            throw new Error(`GeoNames 补查失败 (${error || response.status})`);
        const value = error === 11 ? { missing: true } : body;
        if (!value.missing && String(value.geonameId) !== id)
            throw new Error('GeoNames 补查返回了不同的 ID');
        await this.pool.execute(
            'INSERT INTO region_overseas_lookup(cache_key,payload,expires_at) VALUES(?,?,UTC_TIMESTAMP()+INTERVAL 1 DAY) ON DUPLICATE KEY UPDATE payload=VALUES(payload),expires_at=VALUES(expires_at)',
            [cacheKey, JSON.stringify(value)],
        );
        return value;
    }
    async cachedLookup(id: string): Promise<any | undefined> {
        const [[cached]]: any = await this.pool.execute(
            'SELECT payload FROM region_overseas_lookup WHERE cache_key=? AND expires_at>UTC_TIMESTAMP()',
            [digest([this.account('api'), id])],
        );
        return cached
            ? typeof cached.payload === 'string'
                ? JSON.parse(cached.payload)
                : cached.payload
            : undefined;
    }
    async status() {
        const s = apiSettings();
        return {
            configured: Boolean(s.username),
            hourly: s.hourly,
            daily: s.daily,
            weekly: s.weekly,
            total: s.total,
            reserve: s.reserve,
            expires_at: s.expires_at,
            api_remaining: await this.remaining('api'),
            download_remaining: await this.remaining('download'),
        };
    }
}
