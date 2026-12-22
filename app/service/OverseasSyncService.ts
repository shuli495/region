import {
    KEEP_SCHEMA,
    EVIDENCE_SCHEMA,
    PROPOSAL_SCHEMA,
    type ProposalSelection,
    proposeChanges,
    conflictAdvice,
} from './OverseasAdvice';
import { readVersionState, recordGlobalVersion } from './GlobalVersion';
import { regionDescriptions } from './ConflictReview';
import {
    reviewHash,
    operationImages,
    saveReview,
    completeReview,
    reviewImages,
} from './ChangeReview';
import {
    SCHEDULE_SCHEMA,
    readSchedule,
    nextOverseasSync,
    calendarOccurrence,
} from './SyncSchedule';
import { queueRelease, flushExports } from './DataFiles';
import { spawn } from 'node:child_process';
// Runtime caches may be outside the project and must not be bundled.
const { createReadStream } = process.getBuiltinModule('fs');
const { mkdir, readFile, writeFile, rm } =
    process.getBuiltinModule('fs').promises;
import { homedir } from 'node:os';
const path = process.getBuiltinModule('path');
import { createInterface } from 'node:readline';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import {
    DataHistoryService,
    capture,
    record,
    registerAuto,
    nextVersion,
    assertClean,
} from './DataHistoryService';
import {
    OverseasQuota,
    QUOTA_SCHEMA,
    digest,
    numberSetting,
} from './OverseasQuota';
import {
    planOverseas,
    parseJson,
    sourceKey,
    CountryRules,
    OverseasRecord,
} from './OverseasPlan';

export const OVERSEAS_SCHEMA = [
    ...QUOTA_SCHEMA,
    `CREATE TABLE IF NOT EXISTS region_overseas_archive (
    original_id INT UNSIGNED PRIMARY KEY, country_code CHAR(2) NOT NULL,
    release_version INT UNSIGNED NOT NULL, original JSON NOT NULL, KEY cc(country_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_overseas_exception (
    geo_names_id INT UNSIGNED PRIMARY KEY, country_code CHAR(2) NOT NULL,
    source_data JSON NOT NULL, KEY cc(country_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

    PROPOSAL_SCHEMA,
    KEEP_SCHEMA,
    EVIDENCE_SCHEMA,
    `CREATE TABLE IF NOT EXISTS region_overseas_batch (
    id TINYINT PRIMARY KEY, owner_id BIGINT UNSIGNED NOT NULL, progress JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_overseas_run (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, country_id INT UNSIGNED NOT NULL,
        status VARCHAR(24) NOT NULL, summary JSON, last_error TEXT, release_version INT UNSIGNED,
        checked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        KEY country_history(country_id,id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_overseas_parent_map (
        country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
        target_id INT UNSIGNED NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY(country_id,source_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_overseas_job (
        country_id INT UNSIGNED PRIMARY KEY, country_code CHAR(2) CHARACTER SET ascii NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
        snapshot_dir VARCHAR(1024), source_versions JSON, calibration JSON, summary JSON, last_error TEXT,
        release_version INT UNSIGNED NULL, next_run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY country_code_idx(country_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_overseas_link (
        source VARCHAR(16) CHARACTER SET ascii NOT NULL, external_id VARCHAR(64) CHARACTER SET ascii NOT NULL,
        country_id INT UNSIGNED NOT NULL, region_id INT UNSIGNED NOT NULL,
        baseline LONGTEXT NOT NULL CHECK (JSON_VALID(baseline)), ignored_hash CHAR(64),
        PRIMARY KEY(source,external_id), KEY country_idx(country_id,region_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_overseas_conflict (
        country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
        kind VARCHAR(32) NOT NULL, fingerprint CHAR(64) NOT NULL, detail LONGTEXT NOT NULL CHECK (JSON_VALID(detail)),
        active TINYINT NOT NULL DEFAULT 1, action VARCHAR(24), target_id INT UNSIGNED,
        PRIMARY KEY(country_id,source_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];
const forbidden = new Set(['CN', 'HK', 'MO', 'TW']);
function countryCode(value: unknown) {
    if (
        typeof value !== 'string' ||
        !/^[A-Z]{2}$/.test(value) ||
        forbidden.has(value)
    )
        throw new Error('海外国家代码错误或属于中国维护范围');
    return value;
}
export async function readCountryRules(): Promise<
    Record<string, CountryRules>
> {
    const file =
        process.env.OVERSEAS_RULES_FILE ||
        path.join(process.cwd(), 'config/overseas/rules.json');
    let rules: any;
    try {
        rules = JSON.parse(
            await readFile(/* turbopackIgnore: true */ file, 'utf8'),
        );
    } catch (error: any) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
    if (!rules || typeof rules !== 'object' || Array.isArray(rules))
        throw new Error('海外映射规则必须是对象');
    for (const [code, raw] of Object.entries(rules)) {
        countryCode(code);
        const value = raw as CountryRules;
        if (!value || typeof value !== 'object')
            throw new Error('海外国家规则错误');
        if (
            value.priority !== undefined &&
            (!Number.isSafeInteger(value.priority) || value.priority < 0)
        )
            throw new Error('国家优先级错误');
        if (value.osm_extract && !/^[a-z0-9/-]+$/.test(value.osm_extract))
            throw new Error('OSM 地区包编号错误');
        for (const [source, levels] of Object.entries(value.levels || {})) {
            if (
                !['osm', 'geonames'].includes(source) ||
                !levels ||
                typeof levels !== 'object'
            )
                throw new Error('海外来源映射错误');
            for (const level of Object.values(levels))
                if (!Number.isInteger(level) || level < 300 || level > 899)
                    throw new Error('海外层级映射错误');
        }
        if (
            Object.values(value.owners || {}).some(
                (s) => !['osm', 'geonames'].includes(s),
            )
        )
            throw new Error('海外主来源错误');
    }
    return rules;
}
const localView = (row: any) =>
    Object.fromEntries(
        [
            'parent_id',
            'level_type',
            'name_cn',
            'name_en',
            'name_local',
            'lat',
            'lng',
        ].map((k) => [k, row[k] ?? null]),
    );

export class OverseasSyncService {
    private running = false;
    quota: OverseasQuota;
    constructor(
        private pool: Pool,
        private collector?: (request: any, directory: string) => Promise<void>,
    ) {
        this.quota = new OverseasQuota(pool);
    }
    async setup() {
        for (const sql of [SCHEDULE_SCHEMA, ...OVERSEAS_SCHEMA])
            await this.pool.query(sql);
        // MySQL's JSON parser can round doubles; retain source evidence verbatim.
        for (const [table, column] of [
            ['region_overseas_link', 'baseline'],
            ['region_overseas_conflict', 'detail'],
            ['region_overseas_lookup', 'payload'],
        ]) {
            const [[field]]: any = await this.pool.execute(
                'SELECT DATA_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
                [table, column],
            );
            if (field?.type === 'json')
                await this.pool.query(
                    `ALTER TABLE ${table} MODIFY ${column} LONGTEXT NOT NULL,ADD CHECK(JSON_VALID(${column}))`,
                );
        }
    }
    private async seed() {
        const selected = (process.env.OVERSEAS_COUNTRIES || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        selected.forEach(countryCode);
        const schedule = await readSchedule(this.pool);
        const next = nextOverseasSync(schedule);
        await this.pool.query(
            `INSERT IGNORE INTO region_overseas_job(country_id,country_code,next_run_at)
            SELECT id,UPPER(name_local),? FROM region WHERE level_type=210
            AND name_local REGEXP '^[A-Z]{2}$' AND UPPER(name_local) NOT IN ('CN','HK','MO','TW')
            ${selected.length ? 'AND UPPER(name_local) IN (?)' : ''}`,
            [
                schedule.geonames
                    ? Number.isFinite(next.getTime())
                        ? next
                        : new Date('9999-12-31T00:00:00Z')
                    : new Date(),
                ...(selected.length ? [selected] : []),
            ],
        );
        return selected;
    }
    async status() {
        const selected = await this.seed();
        const [jobs]: any = await this.pool
            .query(`SELECT j.*,r.name_cn,r.name_en,
            (SELECT COUNT(*) FROM region_overseas_exception x WHERE x.country_code=j.country_code
             AND NOT EXISTS (SELECT 1 FROM region_overseas_link l WHERE l.source='geonames' AND l.external_id=CAST(x.geo_names_id AS CHAR CHARACTER SET ascii) AND l.country_id=j.country_id)) AS unresolved,
            (SELECT COUNT(*) FROM region_overseas_evidence e WHERE e.country_id=j.country_id AND
              (EXISTS(SELECT 1 FROM region_overseas_proposal p WHERE p.country_id=e.country_id AND p.source_key=e.source_key AND p.fingerprint=e.fingerprint)
              OR EXISTS(SELECT 1 FROM region_overseas_conflict c WHERE c.country_id=e.country_id AND c.source_key=e.source_key AND c.fingerprint=e.fingerprint AND c.active=1 AND c.action IS NULL))) AS verified,
            (SELECT COUNT(*) FROM region_overseas_conflict c WHERE c.country_id=j.country_id AND c.active=1 AND c.action IS NULL) AS conflicts
            FROM region_overseas_job j JOIN region r ON r.id=j.country_id ORDER BY j.updated_at DESC,j.country_code`);
        const [[latest]]: any = await this.pool.query(
            'SELECT version,status FROM region_data_release WHERE scope=3 ORDER BY version DESC LIMIT 1',
        );
        const [[runtime]]: any = await this.pool.query(
            `SELECT l.owner_id, b.progress FROM
                (SELECT IS_USED_LOCK('region-overseas-run') AS owner_id) l
                LEFT JOIN region_overseas_batch b ON b.id=1 AND (l.owner_id IS NULL OR b.owner_id=l.owner_id)`,
        );
        const progress = runtime.progress && parseJson(runtime.progress);
        const running = runtime.owner_id != null;
        return {
            progress:
                progress && (running || progress.processed === progress.total)
                    ? progress
                    : null,
            enabled: process.env.OVERSEAS_SYNC_ENABLED === 'true',
            running,
            blocked_by_rollback:
                latest?.status === 'rolled_back' ? latest.version : null,
            batch_limit: numberSetting('OVERSEAS_COUNTRIES_PER_RUN', 24)!,
            jobs: jobs.map((job: any) => ({
                ...job,
                eligible:
                    !selected.length || selected.includes(job.country_code),
            })),
            quota: await this.quota.status(),
        };
    }
    async conflicts(code: string) {
        countryCode(code);
        const [rows]: any = await this.pool.execute(
            `SELECT c.* FROM region_overseas_conflict c JOIN region_overseas_job j ON j.country_id=c.country_id WHERE j.country_code=? AND c.active=1 ORDER BY c.source_key`,
            [code],
        );
        return rows.map((r: any) => ({ ...r, detail: parseJson(r.detail) }));
    }
    async resolve(input: any) {
        const code = countryCode(input.country);
        const items = input.items || [input];
        if (
            !Array.isArray(items) ||
            !items.length ||
            items.length > 1000 ||
            new Set(items.map((i: any) => i.source_key)).size !== items.length
        )
            throw new Error('每批需要1-1000个不同项目');
        return new DataHistoryService(this.pool).locked(async (db) => {
            const [[job]]: any = await db.execute(
                'SELECT status FROM region_overseas_job WHERE country_code=? FOR UPDATE',
                [code],
            );
            if (!job || !['conflicts', 'ready'].includes(job.status))
                throw new Error('任务不处于待确认状态');
            for (const item of items) {
                if (
                    typeof item.source_key !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(item.fingerprint) ||
                    ![
                        'keep_local',
                        'use_remote',
                        'delete_local',
                        'link',
                        'reset',
                    ].includes(item.action)
                )
                    throw new Error('海外冲突决定参数错误');
                const [[conflict]]: any = await db.execute(
                    'SELECT c.* FROM region_overseas_conflict c JOIN region_overseas_job j ON j.country_id=c.country_id WHERE j.country_code=? AND c.source_key=? AND c.active=1',
                    [code, item.source_key],
                );
                if (!conflict || conflict.fingerprint !== item.fingerprint)
                    throw new Error('冲突已变化，请刷新');
                if (
                    Object.hasOwn(item, 'expected_action') &&
                    (conflict.action ?? null) !== (item.expected_action ?? null)
                )
                    throw new Error('决定已被其他操作修改，请刷新');
                const detail = parseJson(conflict.detail);
                if (
                    (item.action === 'use_remote' &&
                        conflict.kind !== 'local_changed') ||
                    (item.action === 'delete_local' && !detail.can_delete) ||
                    (item.action === 'link' &&
                        (!Number.isSafeInteger(item.target_id) ||
                            !detail.candidates?.includes(item.target_id)))
                )
                    throw new Error('该冲突不支持此处理方式');
                await db.execute(
                    'UPDATE region_overseas_conflict SET action=?,target_id=? WHERE country_id=? AND source_key=?',
                    [
                        item.action === 'reset' ? null : item.action,
                        item.action === 'link' ? item.target_id : null,
                        conflict.country_id,
                        item.source_key,
                    ],
                );
            }
            await db.execute(
                "UPDATE region_change_review SET status='stale' WHERE id=?",
                [`overseas:${code}`],
            );
            await db.execute(
                "UPDATE region_overseas_job SET status='conflicts',next_run_at=UTC_TIMESTAMP() WHERE country_code=?",
                [code],
            );
            return { accepted: true, saved: items.length };
        });
    }
    private async recordCheck(db: any, countryId: number) {
        await db.execute(
            'INSERT INTO region_overseas_run(country_id,status,summary,last_error,release_version) SELECT country_id,status,summary,last_error,release_version FROM region_overseas_job WHERE country_id=?',
            [countryId],
        );
    }
    async history(code: string) {
        countryCode(code);
        const [rows]: any = await this.pool.execute(
            'SELECT h.* FROM region_overseas_run h JOIN region_overseas_job j ON j.country_id=h.country_id WHERE j.country_code=? ORDER BY h.id DESC LIMIT 10',
            [code],
        );
        return rows.map((r: any) => ({ ...r, summary: parseJson(r.summary) }));
    }
    async parentCandidates(code: string, keyword: string) {
        countryCode(code);
        if (typeof keyword !== 'string' || keyword.length > 128)
            throw new Error('搜索关键词错误');
        const [[job]]: any = await this.pool.execute(
            'SELECT country_id FROM region_overseas_job WHERE country_code=?',
            [code],
        );
        if (!job) throw new Error('国家不存在');
        const [rows]: any = await this.pool.execute(
            `WITH RECURSIVE tree AS (SELECT id FROM region WHERE id=? UNION ALL SELECT r.id FROM region r JOIN tree t ON r.parent_id=t.id)
            SELECT r.id FROM region r JOIN tree t ON t.id=r.id WHERE CONCAT_WS(' ',r.name_cn,r.name_en,r.name_local,r.code) LIKE ? ORDER BY r.depth,r.id LIMIT 30`,
            [job.country_id, `%${keyword}%`],
        );
        return Object.values(
            await regionDescriptions(
                this.pool,
                rows.map((r: any) => Number(r.id)),
            ),
        );
    }
    async mapParent(input: any) {
        const code = countryCode(input.country);
        if (
            !Number.isSafeInteger(input.target_id) ||
            input.target_id < 1 ||
            !/^[a-f0-9]{64}$/.test(input.fingerprint)
        )
            throw new Error('父级映射参数错误');
        await new DataHistoryService(this.pool).locked(async (db) => {
            const [[c]]: any = await db.execute(
                "SELECT c.* FROM region_overseas_conflict c JOIN region_overseas_job j ON j.country_id=c.country_id WHERE j.country_code=? AND c.source_key=? AND c.active=1 AND j.status IN ('conflicts','ready')",
                [code, input.source_key],
            );
            if (!c || c.fingerprint !== input.fingerprint)
                throw new Error('差异已变化，请刷新');
            const detail = parseJson(c.detail);
            if (
                !['parent', 'mapping'].includes(c.kind) ||
                !detail.remote?.parent
            )
                throw new Error('此项没有可修正的父级映射');
            const nodes = await this.countryRows(db, Number(c.country_id));
            const target = nodes.find((r) => Number(r.id) === input.target_id);
            if (!target || Number(target.id) === Number(detail.local?.id))
                throw new Error('请选择同一国家内的有效父级');
            await db.execute(
                'INSERT INTO region_overseas_parent_map(country_id,source_key,target_id) VALUES(?,?,?) ON DUPLICATE KEY UPDATE target_id=VALUES(target_id)',
                [c.country_id, detail.remote.parent, input.target_id],
            );
            await db.execute(
                "UPDATE region_change_review SET status='stale' WHERE id=?",
                [`overseas:${code}`],
            );
            await db.execute(
                "UPDATE region_overseas_job SET status='conflicts' WHERE country_id=?",
                [c.country_id],
            );
        });
        return this.recheck(code);
    }
    async retainUncertain(code: string, expected: string) {
        countryCode(code);
        // A locked, fingerprinted set prevents the confirmation from sweeping in newer work.
        return new DataHistoryService(this.pool).locked(async (db) => {
            const [[job]]: any = await db.execute(
                'SELECT * FROM region_overseas_job WHERE country_code=? FOR UPDATE',
                [code],
            );
            if (!job || !['conflicts', 'suggestions'].includes(job.status))
                throw new Error('任务已变化，请刷新后重试');
            const [rows]: any = await db.execute(
                'SELECT source_key,fingerprint FROM region_overseas_conflict WHERE country_id=? AND active=1 AND action IS NULL ORDER BY source_key',
                [job.country_id],
            );
            const [items]: any = await db.execute(
                'SELECT source_key,fingerprint FROM region_overseas_proposal WHERE country_id=? ORDER BY source_key',
                [job.country_id],
            );
            if (
                (!rows.length && !items.length) ||
                reviewHash([rows, items]) !== expected
            )
                throw new Error('建议已变化，请重新核对');
            await db.execute(
                "UPDATE region_overseas_conflict SET action='keep_local',target_id=NULL WHERE country_id=? AND active=1 AND action IS NULL",
                [job.country_id],
            );
            await db.execute(
                `INSERT INTO region_overseas_keep(country_id,source_key,fingerprint)
            SELECT country_id,source_key,fingerprint FROM region_overseas_proposal WHERE country_id=?
            ON DUPLICATE KEY UPDATE fingerprint=VALUES(fingerprint),decided_at=CURRENT_TIMESTAMP`,
                [job.country_id],
            );
            await db.execute(
                'DELETE FROM region_overseas_proposal WHERE country_id=?',
                [job.country_id],
            );
            const summary = {
                ...parseJson(job.summary),
                changes: 0,
                conflicts: 0,
                groups: {},
                advice: {},
                kept: items.length,
                retained: rows.length,
            };
            const next = nextOverseasSync(await readSchedule(this.pool));
            await db.execute(
                "UPDATE region_overseas_job SET status='completed',summary=?,snapshot_dir=NULL,last_error=NULL,next_run_at=? WHERE country_id=?",
                [
                    JSON.stringify(summary),
                    Number.isFinite(next.getTime())
                        ? next
                        : new Date('9999-12-31T00:00:00Z'),
                    job.country_id,
                ],
            );
            await this.recordCheck(db, job.country_id);
            return { retained: rows.length, kept: items.length };
        });
    }
    async pendingSet(code: string) {
        countryCode(code);
        const [[job]]: any = await this.pool.execute(
            'SELECT country_id FROM region_overseas_job WHERE country_code=?',
            [code],
        );
        if (!job) throw new Error('国家不存在');
        const [rows]: any = await this.pool.execute(
            'SELECT source_key,fingerprint FROM region_overseas_conflict WHERE country_id=? AND active=1 AND action IS NULL ORDER BY source_key',
            [job.country_id],
        );
        const [items]: any = await this.pool.execute(
            'SELECT source_key,fingerprint FROM region_overseas_proposal WHERE country_id=? ORDER BY source_key',
            [job.country_id],
        );
        return {
            hash: reviewHash([rows, items]),
            count: rows.length + items.length,
        };
    }
    async proposals(code: string, category: string, page: number) {
        countryCode(code);
        if (
            !['update', 'add', 'attention', 'dependent'].includes(category) ||
            !Number.isSafeInteger(page) ||
            page < 1
        )
            throw new Error('筛选参数错误');
        const [rows]: any = await this.pool.query(
            `SELECT p.source_key,p.fingerprint,p.detail,e.url,e.reason,e.conclusion FROM region_overseas_proposal p JOIN region_overseas_job j ON p.country_id=j.country_id LEFT JOIN region_overseas_evidence e ON e.country_id=p.country_id AND e.source_key=p.source_key AND e.fingerprint=p.fingerprint WHERE j.country_code=? AND p.category=? ORDER BY (e.conclusion='建议采纳') DESC,e.checked_at DESC,p.source_key LIMIT 51 OFFSET ?`,
            [code, category, (page - 1) * 50],
        );
        const records = rows
            .slice(0, 50)
            .map((r: any) => ({ ...r, detail: parseJson(r.detail) }));
        const parents = await regionDescriptions(
            this.pool,
            records.flatMap((r: any) => [
                r.detail.before.parent_id,
                r.detail.after.parent_id,
            ]),
        );
        for (const row of records) {
            for (const side of [row.detail.before, row.detail.after])
                if (parents[side.parent_id])
                    side.parent_id = parents[side.parent_id].path;
        }
        const [former]: any = await this.pool.execute(
            `SELECT c.source_key AS sourceKey,c.fingerprint,c.detail FROM region_overseas_conflict c JOIN region_overseas_job j USING(country_id) WHERE j.country_code=? AND c.active=1 AND c.action IS NULL AND c.kind IN ('historical','missing') AND JSON_EXTRACT(c.detail,'$.local.level_type')<700 ORDER BY c.source_key`,
            [code],
        );
        return {
            records,
            more: rows.length > 50,
            former: former.map((r: any) => {
                const local = parseJson(r.detail).local;
                return {
                    key: r.sourceKey,
                    fingerprint: r.fingerprint,
                    name:
                        local.name_cn ||
                        local.name_local ||
                        local.name_en ||
                        local.code,
                };
            }),
        };
    }
    async recheck(
        code: string,
        approval?: string,
        selection?: ProposalSelection,
        reset = false,
    ): Promise<any> {
        countryCode(code);
        const [[job]]: any = await this.pool.execute(
            'SELECT j.*,r.name_cn FROM region_overseas_job j JOIN region r ON r.id=j.country_id WHERE j.country_code=?',
            [code],
        );
        if (!job?.snapshot_dir)
            throw new Error('任务快照不存在，请重新检查更新');
        if (
            selection &&
            !['suggestions', 'conflicts', 'ready'].includes(job.status)
        )
            throw new Error('请先刷新任务');
        if (selection && job.status === 'ready') {
            const previous = parseJson(job.summary)?.selection;
            if (!previous || selection.keep) throw new Error('请先撤回采纳');
            const { additional = [], retire = [], ...first } = previous;
            const {
                additional: more = [],
                retire: retiring = [],
                ...next
            } = selection;
            selection = {
                ...first,
                additional: [...additional, next, ...more],
                retire: [...retire, ...retiring],
            };
        }
        if (!reset && !selection && job.status === 'ready')
            selection = parseJson(job.summary)?.selection;
        if (
            reset &&
            (job.status !== 'ready' || !parseJson(job.summary)?.selection)
        )
            throw new Error('建议已变化，请重新核对');
        if (job.status === 'fetching') throw new Error('同步中');
        const result = await this.apply(
            job,
            job.snapshot_dir,
            (await readCountryRules())[code] || {},
            approval,
            selection,
        );
        if (result.partial && approval) {
            // Re-evaluate dependent children only after their parent has a committed ID.
            try {
                await this.recheck(code);
            } catch (error) {
                await this.pool.execute(
                    'UPDATE region_overseas_job SET last_error=? WHERE country_id=?',
                    [String(error).slice(0, 2000), job.country_id],
                );
            }
        }
        return result;
    }
    async run(
        immediate = false,
        requestedCountry?: string,
        started?: () => void,
        cacheOnly = false,
        refreshPending = false,
    ) {
        if (refreshPending && !requestedCountry)
            throw new Error('请选择国家或地区');
        if (requestedCountry) countryCode(requestedCountry);
        if (this.running) {
            if (started || cacheOnly) throw new Error('同步中');
            return;
        }
        this.running = true;
        let lease: PoolConnection | undefined;
        let locked = false;
        try {
            const schedule = await readSchedule(this.pool);
            lease = await this.pool.getConnection();
            const [[lock]]: any = await lease.query(
                "SELECT GET_LOCK('region-overseas-run',0) AS acquired",
            );
            if (Number(lock.acquired) !== 1) {
                if (started || cacheOnly) throw new Error('同步中');
                return;
            }
            locked = true;
            if (
                !immediate &&
                schedule.geonames &&
                !calendarOccurrence(schedule.geonames, new Date(), false)
            )
                return;
            const selected = await this.seed(),
                rules = await readCountryRules();
            const [releases]: any = await lease.query(
                'SELECT status FROM region_data_release WHERE scope=3 ORDER BY version DESC LIMIT 1',
            );
            if (releases[0]?.status === 'rolled_back')
                throw new Error(
                    '海外当前版本已回退，请在发布历史重新应用后继续同步',
                );
            const [jobs]: any = await lease.query(
                `SELECT j.*,r.name_cn,r.name_en FROM region_overseas_job j JOIN region r ON r.id=j.country_id
                WHERE ${requestedCountry ? 'j.country_code=?' : immediate ? '1=1' : 'j.next_run_at<=UTC_TIMESTAMP()'}
                AND j.status <> 'ready'
                ${cacheOnly || refreshPending ? '' : `AND j.status<>'suggestions' AND NOT EXISTS (SELECT 1 FROM region_overseas_conflict c WHERE c.country_id=j.country_id AND c.active=1 AND c.action IS NULL)`}
                ${selected.length ? 'AND j.country_code IN (?)' : ''}
                ORDER BY j.next_run_at,j.country_id`,
                [
                    ...(requestedCountry ? [requestedCountry] : []),
                    ...(selected.length ? [selected] : []),
                ],
            );
            jobs.sort((a: any, b: any) => {
                // Age eventually outranks configured priority, preventing country starvation.
                const score = (j: any) =>
                    (Date.now() - new Date(j.next_run_at).getTime()) / 3600000 +
                    (rules[j.country_code]?.priority || 0);
                return score(b) - score(a);
            });
            const maximum = requestedCountry
                ? 1
                : numberSetting('OVERSEAS_COUNTRIES_PER_RUN', 24)!;
            if (started && !jobs.length)
                throw new Error('当前没有可检查的国家或地区');
            const batch = cacheOnly ? jobs : jobs.slice(0, maximum);
            if (!batch.length) return;
            const progress = {
                total: batch.length,
                processed: 0,
                current: batch[0].country_code,
                completed: 0,
                conflicts: 0,
                ready: 0,
                failed: 0,
                waiting_quota: 0,
            };
            // Persist one snapshot per country so other HTTP workers see the same batch.
            const saveProgress = () =>
                lease.execute(
                    `INSERT INTO region_overseas_batch(id,owner_id,progress) VALUES(1,CONNECTION_ID(),?)
                 ON DUPLICATE KEY UPDATE owner_id=CONNECTION_ID(),progress=VALUES(progress)`,
                    [JSON.stringify(progress)],
                );
            await saveProgress();
            for (const job of batch) {
                countryCode(job.country_code);
                const [claim]: any = await this.pool.execute(
                    "UPDATE region_overseas_job SET status='fetching',attempts=attempts+1,last_error=NULL WHERE country_id=? AND status=? AND attempts=?",
                    [job.country_id, job.status, job.attempts],
                );
                if (!claim.affectedRows) {
                    if (requestedCountry)
                        throw new Error('任务已变化，请刷新后重试');
                    progress.processed++;
                    progress.failed++;
                    progress.current =
                        batch[progress.processed]?.country_code ?? null;
                    await saveProgress();
                    continue;
                }
                if (job === jobs[0]) started?.();
                try {
                    const directory = await this.prepare(
                        job,
                        rules[job.country_code] || {},
                        immediate,
                        cacheOnly,
                        refreshPending,
                    );
                    const result = await this.apply(
                        {
                            ...job,
                            status: 'fetching',
                            attempts: job.attempts + 1,
                        },
                        directory,
                        rules[job.country_code] || {},
                    );
                    if (result.status === 'ready') progress.ready++;
                    else if (
                        result.status === 'conflicts' ||
                        result.status === 'suggestions'
                    )
                        progress.conflicts++;
                    else progress.completed++;
                    const jobsRoot = path.resolve(
                        process.env.OVERSEAS_DATA_DIR ||
                            path.join(homedir(), '.region/overseas'),
                        'jobs',
                    );
                    if (
                        !result.conflicts &&
                        result.status === 'completed' &&
                        !cacheOnly &&
                        path
                            .resolve(directory)
                            .startsWith(jobsRoot + path.sep) &&
                        /^[a-f0-9-]{36}$/.test(path.basename(directory))
                    )
                        await rm(directory, {
                            recursive: true,
                            force: true,
                        }).catch(console.error);
                } catch (error: any) {
                    const message = String(error.message || error).slice(
                        0,
                        2000,
                    );
                    if (
                        !cacheOnly &&
                        !refreshPending &&
                        message.includes('海外快照校验失败')
                    )
                        await this.pool.execute(
                            'UPDATE region_overseas_job SET snapshot_dir=NULL WHERE country_id=?',
                            [job.country_id],
                        );
                    const status = message.includes('DOWNLOAD_BUDGET')
                        ? 'waiting_quota'
                        : 'failed';
                    const retain =
                        (cacheOnly || refreshPending) &&
                        ['conflicts', 'suggestions'].includes(job.status);
                    await this.pool.execute(
                        `UPDATE region_overseas_job SET status=?,last_error=?,next_run_at=UTC_TIMESTAMP()+INTERVAL ${schedule.overseasRetryHours} HOUR WHERE country_id=? AND status='fetching' AND attempts=?`,
                        [
                            retain ? job.status : status,
                            message,
                            job.country_id,
                            job.attempts + 1,
                        ],
                    );
                    await this.recordCheck(this.pool, Number(job.country_id));
                    progress[status]++;
                }
                progress.processed++;
                progress.current =
                    batch[progress.processed]?.country_code ?? null;
                await saveProgress();
            }
        } finally {
            try {
                if (locked)
                    await lease.query(
                        "SELECT RELEASE_LOCK('region-overseas-run')",
                    );
            } finally {
                lease?.release();
                this.running = false;
            }
        }
    }
    private async countryRows(db: any, countryId: number): Promise<any[]> {
        const [rows] = await db.execute(
            `WITH RECURSIVE country AS (
            SELECT id FROM region WHERE id=? UNION ALL SELECT r.id FROM region r JOIN country c ON r.parent_id=c.id
        ) SELECT r.*,d.region_code,d.phone_code,d.zone,d.utc,d.lat,d.lng,d.capital,d.osm_id,d.geo_names_id
        FROM country c JOIN region r ON r.id=c.id LEFT JOIN region_detail d ON d.region_id=r.id`,
            [countryId],
        );
        if (!rows.length) throw new Error('国家根节点不存在');
        return rows;
    }
    private async prepare(
        job: any,
        rules: CountryRules,
        force = false,
        cacheOnly = false,
        refreshPending = false,
    ) {
        let directory = cacheOnly || refreshPending ? null : job.snapshot_dir;
        if (!directory) {
            directory = path.join(
                process.env.OVERSEAS_DATA_DIR ||
                    path.join(homedir(), '.region/overseas'),
                'jobs',
                job.country_code,
                randomUUID(),
            );
            await mkdir(directory, { recursive: true });
            if (!cacheOnly && !refreshPending)
                await this.pool.execute(
                    'UPDATE region_overseas_job SET snapshot_dir=? WHERE country_id=?',
                    [directory, job.country_id],
                );
        }
        // A worker may finish after its parent exits. Only a completed receipt can release its reservation.
        if (!cacheOnly && !refreshPending && job.snapshot_dir) {
            const receipt = await readFile(
                /* turbopackIgnore: true */ path.join(
                    directory,
                    'receipt.json',
                ),
                'utf8',
            ).catch(() => '');
            if (receipt) {
                const saved = JSON.parse(receipt);
                if (
                    saved.country === job.country_code &&
                    Number.isSafeInteger(saved.id) &&
                    saved.id > 0
                )
                    await this.quota.settleDownload(
                        saved.id,
                        saved.used,
                        saved.reserved,
                    );
            }
        }
        try {
            await readFile(
                /* turbopackIgnore: true */ path.join(
                    directory,
                    'manifest.json',
                ),
            );
            return directory;
        } catch (error: any) {
            if (error.code !== 'ENOENT') throw error;
        }
        const reservation = cacheOnly
            ? { amount: 0, id: 0 }
            : await this.quota.reserve('download');
        if (!reservation) throw new Error('DOWNLOAD_BUDGET: 等待下载额度恢复');
        try {
            await writeFile(path.join(directory, 'download-bytes.txt'), '0');
            const rows = await this.countryRows(
                this.pool,
                Number(job.country_id),
            );
            const [links]: any = await this.pool.execute(
                'SELECT * FROM region_overseas_link WHERE country_id=?',
                [job.country_id],
            );
            const sourceSchedule = await readSchedule(this.pool);
            const request = {
                authority: 'geonames',
                reservation_id: reservation.id,
                cache_only: cacheOnly,
                country: job.country_code,
                geonames_ids: [
                    ...new Set([
                        ...rows
                            .filter(
                                (r) =>
                                    Number(r.id) !== Number(job.country_id) &&
                                    r.geo_names_id,
                            )
                            .map((r) => String(r.geo_names_id)),
                        ...links
                            .filter((l: any) => l.source === 'geonames')
                            .map((l: any) => l.external_id),
                    ]),
                ],
                cache_directory: path.join(
                    process.env.OVERSEAS_DATA_DIR ||
                        path.join(homedir(), '.region/overseas'),
                    'cache',
                    job.country_code,
                ),
                download_budget: reservation.amount,
                geonames_scheduled: !force && Boolean(sourceSchedule.geonames),
                geonames_due_at: sourceSchedule.geonames
                    ? (calendarOccurrence(
                          sourceSchedule.geonames,
                          new Date(),
                          false,
                      )?.toISOString() ?? null)
                    : null,
            };
            await writeFile(
                path.join(directory, 'request.json'),
                JSON.stringify(request),
            );
            if (this.collector) await this.collector(request, directory);
            else await this.collect(path.join(directory, 'request.json'));
        } finally {
            const used = Number(
                await readFile(
                    /* turbopackIgnore: true */
                    path.join(directory, 'download-bytes.txt'),
                    'utf8',
                ).catch(() => String(reservation.amount)),
            );
            if (!cacheOnly)
                await this.quota.settleDownload(
                    reservation.id,
                    used,
                    reservation.amount,
                );
        }
        return directory;
    }
    private collect(requestFile: string) {
        return new Promise<void>((resolve, reject) => {
            const child = spawn(
                /* turbopackIgnore: true */
                process.env.OVERSEAS_PYTHON || 'python3',
                [
                    path.join(process.cwd(), 'scripts/overseas-source.py'),
                    requestFile,
                ],
                { stdio: ['ignore', 'ignore', 'pipe'] },
            );
            let error = '';
            child.stderr.on('data', (b) => {
                error = (error + b.toString()).slice(-4000);
            });
            const timeout = setTimeout(
                () => {
                    child.kill('SIGTERM');
                    setTimeout(() => child.kill('SIGKILL'), 2000).unref();
                },
                numberSetting('OVERSEAS_WORKER_TIMEOUT_SECONDS', 3600)! * 1000,
            );
            child.once('error', (e) => {
                clearTimeout(timeout);
                reject(new Error(`海外采集程序无法启动: ${e.message}`));
            });
            child.once('close', (code) => {
                clearTimeout(timeout);
                code === 0
                    ? resolve()
                    : reject(new Error(error || '海外采集失败或超时'));
            });
        });
    }
    private async readSnapshot(directory: string) {
        const manifest = JSON.parse(
            await readFile(
                /* turbopackIgnore: true */ path.join(
                    directory,
                    'manifest.json',
                ),
                'utf8',
            ),
        );
        if (
            manifest.sources?.osm?.root_missing &&
            !manifest.sources?.geonames?.records
        )
            throw new Error('OSM 国家边界缺失，已暂停分析');
        const rows: OverseasRecord[] = [];
        for (const source of manifest.authority === 'geonames'
            ? ['geonames']
            : ['geonames', 'osm']) {
            const file = path.join(directory, source + '.jsonl');
            const { createHash } = await import('node:crypto');
            const checksum = createHash('sha256');
            for await (const chunk of createReadStream(
                /* turbopackIgnore: true */ file,
            ))
                checksum.update(chunk);
            if (checksum.digest('hex') !== manifest.sources?.[source]?.sha256)
                throw new Error('海外快照校验失败');
            const input = createInterface({
                input: createReadStream(/* turbopackIgnore: true */ file),
                crlfDelay: Infinity,
            });
            for await (const line of input) {
                const row = JSON.parse(line);
                if (
                    row.source !== source ||
                    typeof row.external_id !== 'string' ||
                    !/^(?:\d+|(?:node|way|relation|unknown)\/\d+)$/.test(
                        row.external_id,
                    )
                )
                    throw new Error('海外快照对象格式错误');
                if (source !== 'osm' || !manifest.sources.osm.root_missing)
                    rows.push(row);
                if (rows.length % 1000 === 0) await yieldLoop();
            }
        }
        if (!rows.length) throw new Error('来源快照为空');
        if (
            manifest.authority === 'geonames' &&
            rows.filter((row) => row.is_country && !row.deleted).length !== 1
        )
            throw new Error('GeoNames 国家根节点缺失');
        return { rows, manifest };
    }
    private async supplement(
        rows: OverseasRecord[],
        country: string,
        locals: any[],
        links: any[],
        cachedOnly = false,
    ) {
        let count = 0;
        const depths = new Map(
            locals
                .filter((r) => r.geo_names_id)
                .map((r) => [String(r.geo_names_id), Number(r.depth)]),
        );
        const ignored = new Map(
            links.map((l) => [sourceKey(l), l.ignored_hash]),
        );
        const candidates = rows.filter(
            (r) =>
                r.source === 'geonames' &&
                r.deleted &&
                ignored.get(sourceKey(r)) !== digest(r),
        );
        candidates.sort(
            (a, b) =>
                (depths.get(a.external_id) ?? 1000) -
                (depths.get(b.external_id) ?? 1000),
        );
        for (const row of candidates) {
            let value = await this.quota.cachedLookup(row.external_id);
            if (value === undefined) {
                if (
                    cachedOnly ||
                    count >= numberSetting('GEONAMES_LOOKUPS_PER_RUN', 100)!
                )
                    continue;
                count++;
                try {
                    value = await this.quota.lookup(row.external_id);
                } catch (error) {
                    // An optional lookup outage must not discard an otherwise valid country snapshot.
                    row.issue = 'GeoNames 补查暂不可用，等待复查';
                    break;
                }
            }
            if (!value || value.missing) continue;
            // Successful lookups in a different country are evidence for a conflict, never an automatic move.
            if (value.countryCode !== country) {
                row.issue = `GeoNames 对象已归属其他国家 (${value.countryCode || '未知'})`;
                continue;
            }
            if (!/^ADM[1-5]$/.test(value.fcode || '')) continue;
            const candidatesForParent = rows.filter(
                (r) =>
                    r.source === 'geonames' &&
                    r.external_id !== row.external_id &&
                    r.feature === 'ADM' + (Number(value.fcode.at(-1)) - 1) &&
                    r.admin?.every(
                        (v: string, i: number) =>
                            !v || v === value['adminCode' + (i + 1)],
                    ),
            );
            const target =
                candidatesForParent.length === 1
                    ? candidatesForParent[0]
                    : undefined;
            Object.assign(row, {
                deleted: false,
                feature: value.fcode,
                name_local: value.toponymName || value.name,
                parent: target ? sourceKey(target) : undefined,
                parent_is_country: value.fcode === 'ADM1',
                lat: Number(value.lat),
                lng: Number(value.lng),
                issue: undefined,
            });
            if (!target && value.fcode !== 'ADM1')
                row.issue = 'API 已找到记录，但行政父级仍未匹配';
        }
    }
    async apply(
        job: any,
        directory: string,
        rules: CountryRules = {},
        approval?: string,
        selection?: ProposalSelection,
    ) {
        countryCode(job.country_code);
        const snapshot = await this.readSnapshot(directory);
        const previous = parseJson(job.source_versions);
        for (const source of snapshot.manifest.authority === 'geonames'
            ? ['geonames']
            : ['geonames', 'osm']) {
            const next = snapshot.manifest.sources[source],
                old = previous?.[source];
            if (source === 'osm' && next.root_missing) continue;
            if (old?.records >= 100 && next.records < old.records * 0.5)
                throw new Error('来源记录减少超过一半，已暂停分析');
            if (
                Date.parse(next.date || next.timestamp) <
                Date.parse(old?.date || old?.timestamp)
            )
                throw new Error('来源版本倒退，已暂停分析');
        }
        if (
            snapshot.rows.some(
                (r) =>
                    r.source === 'geonames' &&
                    r.country &&
                    r.country !== job.country_code &&
                    !r.deleted,
            )
        )
            throw new Error('来源国家不一致');
        const [lookupLinks]: any = await this.pool.execute(
            'SELECT * FROM region_overseas_link WHERE country_id=?',
            [job.country_id],
        );
        await this.supplement(
            snapshot.rows,
            job.country_code,
            await this.countryRows(this.pool, Number(job.country_id)),
            lookupLinks,
            Boolean(snapshot.manifest.cache_only),
        );
        const db = await this.pool.getConnection();
        let locked = false;
        try {
            const [[lock]]: any = await db.query(
                "SELECT GET_LOCK('region-data-patch',0) AS acquired",
            );
            if (Number(lock.acquired) !== 1)
                throw new Error('其他更新正在运行，海外快照已保存，稍后重试');
            locked = true;
            await db.beginTransaction();
            const globalBefore = await readVersionState(db);
            const [[lastRelease]]: any = await db.query(
                'SELECT status FROM region_data_release WHERE scope=3 ORDER BY version DESC LIMIT 1',
            );
            if (lastRelease?.status === 'rolled_back')
                throw new Error(
                    '海外当前版本已回退，请在发布历史重新应用后继续同步',
                );
            if (approval) {
                const [[receipt]]: any = await db.execute(
                    'SELECT * FROM region_change_review WHERE id=?',
                    [`overseas:${job.country_code}`],
                );
                if (
                    receipt?.status === 'completed' &&
                    receipt.fingerprint === approval
                ) {
                    await recordGlobalVersion(db, globalBefore);
                    await db.commit();
                    return {
                        status: 'completed',
                        version: receipt.release_version,
                        conflicts: 0,
                        changes: 0,
                    };
                }
            }
            const [[currentJob]]: any = await db.execute(
                'SELECT status,snapshot_dir,attempts FROM region_overseas_job WHERE country_id=? FOR UPDATE',
                [job.country_id],
            );
            if (
                job.attempts !== undefined &&
                (currentJob.attempts !== job.attempts ||
                    (job.status !== 'fetching' &&
                        (currentJob.status !== job.status ||
                            job.snapshot_dir !== currentJob.snapshot_dir)))
            ) {
                throw new Error('同步批次已变化');
            }
            await assertClean(db, 3);
            const all = await this.countryRows(db, Number(job.country_id));
            const country = all.find(
                (r) => Number(r.id) === Number(job.country_id),
            );
            if (
                String(country.name_local).toUpperCase() !== job.country_code ||
                country.name_cn === '中国' ||
                country.code === '296' ||
                forbidden.has(country.name_local)
            )
                throw new Error('国家归属已经变化，停止海外同步');
            const locals = all.filter(
                (r) => Number(r.id) !== Number(job.country_id),
            );
            const [links]: any = await db.execute(
                'SELECT * FROM region_overseas_link WHERE country_id=?',
                [job.country_id],
            );
            const [decisions]: any = await db.execute(
                'SELECT * FROM region_overseas_conflict WHERE country_id=?',
                [job.country_id],
            );
            const rootRecord = snapshot.rows.find(
                (r) =>
                    r.source === 'geonames' &&
                    r.is_country &&
                    r.country === job.country_code,
            );
            if (snapshot.manifest.authority === 'geonames' && !rootRecord)
                throw new Error('GeoNames 国家根节点缺失');
            const rootFields: Record<string, any> = {},
                rootDetail: Record<string, any> = {};
            if (rootRecord) {
                for (const field of ['name_cn', 'name_en'])
                    if (
                        typeof rootRecord[field] === 'string' &&
                        rootRecord[field].length > 0 &&
                        rootRecord[field].length <=
                            (field === 'name_cn' ? 64 : 128) &&
                        rootRecord[field] !== country[field]
                    )
                        rootFields[field] = rootRecord[field];
                for (const field of ['lat', 'lng'])
                    if (
                        Number.isFinite(rootRecord[field]) &&
                        Math.abs(rootRecord[field]) <=
                            (field === 'lat' ? 90 : 180) &&
                        rootRecord[field] !== country[field]
                    )
                        rootDetail[field] = rootRecord[field];
                for (const field of ['region_code', 'phone_code'])
                    if (
                        typeof rootRecord[field] === 'string' &&
                        rootRecord[field].length <= 32 &&
                        rootRecord[field] !== country[field]
                    )
                        rootDetail[field] = rootRecord[field];
                if (
                    Number(rootRecord.external_id) !==
                    Number(country.geo_names_id)
                )
                    rootDetail.geo_names_id = Number(rootRecord.external_id);
            }
            let rootChanged =
                Object.keys(rootFields).length +
                    Object.keys(rootDetail).length >
                0;
            const geoPrimary = snapshot.manifest.authority === 'geonames';
            const excluded = new Set<string>();
            if (geoPrimary) {
                const [held]: any = await db.execute(
                    'SELECT geo_names_id,source_data FROM region_overseas_exception WHERE country_code=?',
                    [job.country_code],
                );
                const previous = new Map(
                    held.map((h: any) => [
                        String(h.geo_names_id),
                        parseJson(h.source_data),
                    ]),
                );
                const active = new Set(
                    locals
                        .filter((row) => row.geo_names_id)
                        .map((row) => String(row.geo_names_id)),
                );
                for (const row of snapshot.rows) {
                    const original = previous.get(row.external_id);
                    // Only defer an unchanged unresolved record. A new parent or a changed
                    // source version must be evaluated on the next pass.
                    if (!original || active.has(row.external_id) || !row.issue)
                        continue;
                    if (digest(original) === digest(row))
                        excluded.add(row.external_id);
                }
            }
            const descendants = snapshot.rows.filter(
                (r) => !r.is_country && !excluded.has(r.external_id),
            );
            const calibration: CountryRules = parseJson(job.calibration) || {};
            const [parentMaps]: any = await db.execute(
                'SELECT source_key,target_id FROM region_overseas_parent_map WHERE country_id=?',
                [job.country_id],
            );
            const effective: CountryRules = {
                parents: Object.fromEntries(
                    parentMaps
                        .filter((m: any) =>
                            all.some(
                                (r) => Number(r.id) === Number(m.target_id),
                            ),
                        )
                        .map((m: any) => [m.source_key, Number(m.target_id)]),
                ),
                ...rules,
                levels: {
                    osm: { ...calibration.levels?.osm, ...rules.levels?.osm },
                    geonames: {
                        ...calibration.levels?.geonames,
                        ...rules.levels?.geonames,
                    },
                },
                owners: { ...calibration.owners, ...rules.owners },
            };
            if (geoPrimary) {
                effective.authority = 'geonames';
                effective.levels = { geonames: { ...rules.levels?.geonames } };
                effective.owners = {};
                // A manual map may fill a gap, but never supersede a known GeoNames parent.
                const known = new Set(
                    links
                        .filter((l: any) => l.source === 'geonames')
                        .map((l: any) => sourceKey(l)),
                );
                for (const row of locals)
                    if (row.geo_names_id)
                        known.add('geonames:' + row.geo_names_id);
                effective.parents = Object.fromEntries(
                    Object.entries(effective.parents || {}).filter(
                        ([key]) =>
                            key.startsWith('geonames:') && !known.has(key),
                    ),
                );
            }
            let plan = planOverseas(
                country,
                locals,
                descendants,
                links,
                effective,
                decisions,
            );
            if (!geoPrimary && !job.calibration) {
                const initial = plan.calibration;
                effective.levels = {
                    osm: { ...initial.levels?.osm, ...rules.levels?.osm },
                    geonames: {
                        ...initial.levels?.geonames,
                        ...rules.levels?.geonames,
                    },
                };
                effective.owners = { ...initial.owners, ...rules.owners };
                plan = planOverseas(
                    country,
                    locals,
                    descendants,
                    links,
                    effective,
                    decisions,
                );
                await db.execute(
                    'UPDATE region_overseas_job SET calibration=? WHERE country_id=?',
                    [JSON.stringify(initial), job.country_id],
                );
            }
            await db.execute(
                'UPDATE region_overseas_conflict SET active=0 WHERE country_id=?',
                [job.country_id],
            );
            const adviceCounts: Record<string, number> = {};
            for (const c of plan.reviewed)
                c.detail.advice = conflictAdvice(c.kind, c.detail);
            for (const c of plan.conflicts) {
                const category = c.detail.advice.category;
                adviceCounts[category] = (adviceCounts[category] || 0) + 1;
            }
            for (let i = 0; i < plan.reviewed.length; i += 250) {
                const values = plan.reviewed
                    .slice(i, i + 250)
                    .map((c) => [
                        job.country_id,
                        c.source_key,
                        c.kind,
                        c.fingerprint,
                        JSON.stringify(c.detail),
                        1,
                    ]);
                await db.query(
                    `INSERT INTO region_overseas_conflict(country_id,source_key,kind,fingerprint,detail,active) VALUES ?
                ON DUPLICATE KEY UPDATE kind=VALUES(kind),detail=VALUES(detail),active=1,
                action=IF(fingerprint=VALUES(fingerprint),action,NULL),target_id=IF(fingerprint=VALUES(fingerprint),target_id,NULL),fingerprint=VALUES(fingerprint)`,
                    [values],
                );
            }
            let proposals = proposeChanges(
                plan.changes,
                locals,
                descendants,
                plan.associations,
            );
            if (rootChanged && rootRecord) {
                const after = { ...rootFields, ...rootDetail };
                const detail = {
                    name: country.name_cn || country.name_en,
                    before: Object.fromEntries(
                        Object.keys(after).map((k) => [k, country[k]]),
                    ),
                    after,
                    action: '更新国家信息',
                    reason: '国家级字段需单独确认',
                    risk: '高',
                    confidence: '中',
                    sources: [
                        {
                            key: sourceKey(rootRecord),
                            version: rootRecord.source_version,
                        },
                    ],
                };
                proposals.push({
                    key: sourceKey(rootRecord),
                    category: 'attention',
                    detail,
                    fingerprint: reviewHash(detail),
                });
            }
            const structuralChanges = proposals.filter(
                (p) =>
                    p.detail.before.parent_id != null ||
                    (geoPrimary && p.detail.before.level_type != null),
            ).length;
            const missing = plan.conflicts.filter(
                (c) => c.kind === 'missing',
            ).length;
            const possibleOverlap =
                geoPrimary &&
                locals.length > 0 &&
                proposals.filter(
                    (p) => p.category === 'add' || p.category === 'dependent',
                ).length > Math.max(20, locals.length * 0.2);
            const quality = possibleOverlap
                ? '新增范围较大，请核对旧库重复项'
                : missing > Math.max(20, locals.length * 0.2)
                  ? '来源缺失比例异常'
                  : structuralChanges > Math.max(20, locals.length * 0.1)
                    ? '行政归属变更集中'
                    : null;
            if (
                quality &&
                selection &&
                [selection, ...(selection.additional || [])].some(
                    (item) => !item.key,
                )
            )
                throw new Error('来源异常，请逐项确认');

            const [kept]: any = await db.execute(
                'SELECT source_key,fingerprint FROM region_overseas_keep WHERE country_id=?',
                [job.country_id],
            );
            const decisionsByKey = new Map(
                kept.map((r: any) => [r.source_key, r.fingerprint]),
            );
            const ignored = new Set(
                proposals
                    .filter((p) => decisionsByKey.get(p.key) === p.fingerprint)
                    .map((p) => p.key),
            );
            proposals = proposals.filter((p) => !ignored.has(p.key));
            const selectedKeys = new Set<string>();
            if (selection) {
                for (const item of [
                    selection,
                    ...(selection.additional || []),
                ]) {
                    const matches = proposals.filter(
                        (p) =>
                            p.category === item.category &&
                            (!item.key || p.key === item.key),
                    );
                    if (
                        !matches.length ||
                        (!item.key && item.category === 'attention') ||
                        (item.key
                            ? matches[0].fingerprint
                            : reviewHash(
                                  matches.map((p) => p.fingerprint).sort(),
                              )) !== item.hash
                    )
                        throw new Error('建议已变化，请重新核对');
                    for (const p of matches) selectedKeys.add(p.key);
                }
                const chosen = proposals.filter((p) => selectedKeys.has(p.key));
                if (!selection.keep) {
                    for (const p of chosen) {
                        const parent = p.detail.after.parent_id;
                        if (
                            typeof parent === 'string' &&
                            !selectedKeys.has(parent)
                        )
                            throw new Error('请同时选择依赖的新父级');
                    }
                }
                if (selection.keep) {
                    for (let i = 0; i < chosen.length; i += 250) {
                        await db.query(
                            `INSERT INTO region_overseas_keep(country_id,source_key,fingerprint) VALUES ?
                        ON DUPLICATE KEY UPDATE fingerprint=VALUES(fingerprint),decided_at=CURRENT_TIMESTAMP`,
                            [
                                chosen
                                    .slice(i, i + 250)
                                    .map((p) => [
                                        job.country_id,
                                        p.key,
                                        p.fingerprint,
                                    ]),
                            ],
                        );
                    }
                    for (const key of selectedKeys) ignored.add(key);
                    proposals = proposals.filter(
                        (p) => !selectedKeys.has(p.key),
                    );
                }
            }
            if (ignored.size) {
                plan.changes = plan.changes.filter((c) => !ignored.has(c.key));
                plan.associations = plan.associations.filter(
                    (a) => !ignored.has(sourceKey(a.record)),
                );
                if (rootRecord && ignored.has(sourceKey(rootRecord))) {
                    rootChanged = false;
                    for (const field of Object.keys(rootFields))
                        delete rootFields[field];
                    for (const field of Object.keys(rootDetail))
                        delete rootDetail[field];
                }
            }
            const groups: Record<string, { count: number; hash: string }> = {};
            for (const category of [
                'update',
                'add',
                'attention',
                'dependent',
            ]) {
                const items = proposals.filter((p) => p.category === category);
                if (items.length)
                    groups[category] = {
                        count: items.length,
                        hash: reviewHash(
                            items.map((p) => p.fingerprint).sort(),
                        ),
                    };
            }
            await db.execute(
                'DELETE FROM region_overseas_proposal WHERE country_id=?',
                [job.country_id],
            );
            for (let i = 0; i < proposals.length; i += 250) {
                await db.query(
                    'INSERT INTO region_overseas_proposal(country_id,source_key,category,fingerprint,detail) VALUES ?',
                    [
                        proposals
                            .slice(i, i + 250)
                            .map((p) => [
                                job.country_id,
                                p.key,
                                p.category,
                                p.fingerprint,
                                JSON.stringify(p.detail),
                            ]),
                    ],
                );
            }
            const summary: any = {
                quality,
                changes: plan.changes.length + (rootChanged ? 1 : 0),
                conflicts: plan.conflicts.length,
                skipped: plan.skipped + excluded.size,
                unresolved: excluded.size,
                inferred_levels: plan.inferred_levels,
                authority: snapshot.manifest.authority,
                advice: adviceCounts,
                groups,
                selection: selection?.keep ? undefined : selection,
                kept: ignored.size,
                unavailable: snapshot.manifest.sources.osm?.root_missing
                    ? 'OSM 国家边界缺失，仅核对 GeoNames'
                    : null,
                sources: {
                    geonames: snapshot.manifest.sources.geonames.date,
                    osm: snapshot.manifest.sources.osm?.timestamp,
                },
            };

            if (selection && !selection.keep) {
                plan.changes = plan.changes.filter((c) =>
                    selectedKeys.has(c.key),
                );
                const selectedIds = new Set(
                    plan.changes.map((c) => c.id ?? c.key),
                );
                plan.associations = plan.associations.filter((a) =>
                    selectedIds.has(a.id),
                );
                // Retire a former division only after every child has a destination in this transaction.
                for (const old of selection.retire || []) {
                    const conflict = plan.conflicts.find(
                        (c) =>
                            c.source_key === old.key &&
                            c.fingerprint === old.fingerprint,
                    );
                    const id = conflict?.detail.local?.id;
                    if (
                        !id ||
                        !['historical', 'missing'].includes(conflict.kind) ||
                        !locals.some((r) => r.id === id) ||
                        plan.changes.some((c) => c.id === id) ||
                        !plan.changes.some(
                            (c) => c.record || c.fields?.parent_id,
                        )
                    )
                        throw new Error('原区划已变化或缺少迁移目标');
                    plan.changes.push({ id, key: old.key, remove: true });
                    plan.associations = plan.associations.filter(
                        (a) => a.id !== id,
                    );
                }
                if (!rootRecord || !selectedKeys.has(sourceKey(rootRecord))) {
                    rootChanged = false;
                    for (const field of Object.keys(rootFields))
                        delete rootFields[field];
                    for (const field of Object.keys(rootDetail))
                        delete rootDetail[field];
                }
            }
            const partial =
                !!selection &&
                !selection.keep &&
                (summary.changes > selectedKeys.size ||
                    plan.conflicts.length > 0);
            if (
                (!selection || selection.keep) &&
                (plan.conflicts.length ||
                    ((ignored.size ||
                        snapshot.manifest.cache_only ||
                        geoPrimary ||
                        snapshot.manifest.sources.osm?.provider ||
                        snapshot.manifest.sources.osm?.source_mode) &&
                        proposals.length))
            ) {
                const status = plan.conflicts.length
                    ? 'conflicts'
                    : 'suggestions';
                await db.execute(
                    "UPDATE region_change_review SET status='stale' WHERE id=?",
                    [`overseas:${job.country_code}`],
                );
                await db.execute(
                    `UPDATE region_overseas_job SET status=?,snapshot_dir=?,summary=?,last_error=NULL,next_run_at=UTC_TIMESTAMP()+INTERVAL ${(await readSchedule(this.pool)).overseasRetryHours} HOUR WHERE country_id=?`,
                    [
                        status,
                        directory,
                        JSON.stringify(summary),
                        job.country_id,
                    ],
                );
                await this.recordCheck(db, Number(job.country_id));
                await recordGlobalVersion(db, globalBefore);
                await db.commit();
                return { ...summary, status };
            }
            const reviewId = `overseas:${job.country_code}`;
            const fingerprint = reviewHash([
                selection || null,
                proposals.map((p) => p.fingerprint).sort(),
                all.sort((a, b) => Number(a.id) - Number(b.id)),
                snapshot.rows,
                effective,
                decisions
                    .filter((d: any) => d.action)
                    .map((d: any) => [
                        d.source_key,
                        d.fingerprint,
                        d.action,
                        d.target_id,
                    ])
                    .sort(),
            ]);
            const [[review]]: any = await db.execute(
                'SELECT * FROM region_change_review WHERE id=?',
                [reviewId],
            );
            const publishing = Boolean(
                approval &&
                review?.status === 'ready' &&
                review.fingerprint === approval &&
                fingerprint === approval,
            );
            if (publishing)
                await new DataHistoryService(this.pool).checkImages(
                    db,
                    await reviewImages(db, reviewId),
                    'before',
                );
            await db.query('SAVEPOINT overseas_preview');
            await db.execute(
                "UPDATE region_overseas_job SET status='applying' WHERE country_id=?",
                [job.country_id],
            );
            let version: number | null = null;
            const references = new Map<string, number>();
            for (const l of links)
                references.set(sourceKey(l), Number(l.region_id));
            for (const association of plan.associations)
                if (typeof association.id === 'number')
                    references.set(
                        sourceKey(association.record),
                        association.id,
                    );
            if (plan.changes.length || rootChanged) {
                // Only the selected rows, their affected parents and moved subtrees belong in a partial release.
                const affected = new Set<number>();
                const moving = new Set<number>();
                if (rootChanged) affected.add(Number(country.id));
                const localById = new Map(
                    all.map((row) => [Number(row.id), row]),
                );
                for (const change of plan.changes) {
                    if (change.id) affected.add(change.id);
                    const oldParent = localById.get(change.id)?.parent_id;
                    const parent = change.parent ?? change.fields?.parent_id;
                    if (
                        change.remove ||
                        (parent !== undefined &&
                            Number(parent) !== Number(oldParent))
                    ) {
                        if (oldParent) affected.add(Number(oldParent));
                        if (typeof parent === 'number') affected.add(parent);
                        if (change.id && !change.remove) moving.add(change.id);
                    }
                }
                if (moving.size) {
                    const children = new Map<number, number[]>();
                    for (const row of locals) {
                        const parent = Number(row.parent_id);
                        if (!children.has(parent)) children.set(parent, []);
                        children.get(parent)!.push(Number(row.id));
                    }
                    for (const parent of moving)
                        for (const child of children.get(parent) || []) {
                            moving.add(child);
                            affected.add(child);
                        }
                }
                await capture(
                    db,
                    selection ? [...affected] : all.map((r) => Number(r.id)),
                );
                if (Object.keys(rootFields).length)
                    await db.execute(
                        `UPDATE region SET ${Object.keys(rootFields)
                            .map((k) => `\`${k}\`=?`)
                            .join(',')} WHERE id=?`,
                        [...Object.values(rootFields), country.id],
                    );
                if (Object.keys(rootDetail).length)
                    await db.execute(
                        `INSERT INTO region_detail(region_id,${Object.keys(rootDetail).join(',')}) VALUES(?,${Object.keys(
                            rootDetail,
                        )
                            .map(() => '?')
                            .join(',')}) ON DUPLICATE KEY UPDATE ${Object.keys(
                            rootDetail,
                        )
                            .map((k) => `${k}=VALUES(${k})`)
                            .join(',')}`,
                        [country.id, ...Object.values(rootDetail)],
                    );
                for (const change of plan.changes) {
                    if (change.remove) {
                        const [[child]]: any = await db.execute(
                            'SELECT id FROM region WHERE parent_id=? LIMIT 1 FOR UPDATE',
                            [change.id],
                        );
                        if (child)
                            throw new Error('原区划仍有下级，请先完成迁移');
                        await db.execute(
                            'DELETE FROM region_overseas_link WHERE country_id=? AND region_id=?',
                            [job.country_id, change.id],
                        );
                        for (const table of [
                            'region_search',
                            'region_detail',
                            'region',
                        ])
                            await db.execute(
                                `DELETE FROM ${table} WHERE ${table === 'region' ? 'id' : 'region_id'}=?`,
                                [change.id],
                            );
                        continue;
                    }
                    const values =
                        change.fields ||
                        Object.fromEntries(
                            ['name_cn', 'name_en', 'name_local', 'lat', 'lng']
                                .filter(
                                    (k) =>
                                        change.record[k] !== undefined &&
                                        change.record[k] !== null,
                                )
                                .map((k) => [k, change.record[k]]),
                        );
                    if (change.id === undefined) {
                        const parent =
                            typeof change.parent === 'string'
                                ? references.get(change.parent)
                                : change.parent;
                        if (!parent) throw new Error('新增地区父级尚未提交');
                        const [[p]]: any = await db.execute(
                            'SELECT depth,level_type FROM region WHERE id=?',
                            [parent],
                        );
                        if (!p || Number(p.level_type) > change.level_type)
                            throw new Error('新增地区层级顺序错误');
                        const [created]: any = await db.execute(
                            'INSERT INTO region(code,parent_id,level_type,depth,name_cn,name_en,name_local) VALUES(?,?,?,?,?,?,?)',
                            [
                                change.record.source === 'geonames'
                                    ? 'gn:' + change.record.external_id
                                    : 'osm:' + change.record.external_id,
                                parent,
                                change.level_type,
                                p.depth + 1,
                                values.name_cn || null,
                                values.name_en || null,
                                values.name_local || null,
                            ],
                        );
                        change.id = Number(created.insertId);
                        references.set(change.key, change.id);
                        await db.execute(
                            'INSERT IGNORE INTO audit_scope VALUES(?)',
                            [change.id],
                        );
                    } else {
                        const core = Object.keys(values).filter(
                            (k) => !['lat', 'lng'].includes(k),
                        );
                        if (core.length)
                            await db.execute(
                                `UPDATE region SET ${core.map((k) => `\`${k}\`=?`).join(',')} WHERE id=?`,
                                [
                                    ...core.map((k) =>
                                        typeof values[k] === 'string' &&
                                        k === 'parent_id'
                                            ? references.get(values[k])
                                            : values[k],
                                    ),
                                    change.id,
                                ],
                            );
                    }
                    const details: any = Object.fromEntries(
                        ['lat', 'lng']
                            .filter((k) => values[k] !== undefined)
                            .map((k) => [k, values[k]]),
                    );
                    if (change.record?.source === 'geonames')
                        details.geo_names_id = Number(
                            change.record.external_id,
                        );
                    if (change.record?.source === 'osm')
                        details.osm_id = change.record.external_id
                            .split('/')
                            .at(-1);
                    if (Object.keys(details).length)
                        await db.execute(
                            `INSERT INTO region_detail(region_id,${Object.keys(details).join(',')}) VALUES(?,${Object.keys(
                                details,
                            )
                                .map(() => '?')
                                .join(
                                    ',',
                                )}) ON DUPLICATE KEY UPDATE ${Object.keys(
                                details,
                            )
                                .map((k) => `${k}=VALUES(${k})`)
                                .join(',')}`,
                            [change.id, ...Object.values(details)],
                        );
                }
                if (geoPrimary) {
                    const [[invalid]]: any = await db.query(
                        'SELECT r.id FROM region r JOIN region p ON p.id=r.parent_id JOIN audit_scope a ON a.id=r.id WHERE r.level_type<p.level_type LIMIT 1',
                    );
                    if (invalid)
                        throw new Error('请同时核对父级和下级的行政层级');
                }
                // Rebuild depths from the unchanged country root, not from stale child depths.
                const [[integrity]]: any = await db.execute(
                    `WITH RECURSIVE tree AS (SELECT id,depth,level_type FROM region WHERE id=? UNION ALL SELECT r.id,t.depth+1,r.level_type FROM region r JOIN tree t ON r.parent_id=t.id) SELECT COUNT(*) AS n FROM tree`,
                    [job.country_id],
                );
                const expectedCount =
                    all.length +
                    plan.changes.filter((c) => c.record).length -
                    plan.changes.filter((c) => c.remove).length;
                if (Number(integrity.n) !== expectedCount)
                    throw new Error('更新将产生循环或断开的行政关系');
                await db.execute(
                    `WITH RECURSIVE tree AS (SELECT id,depth FROM region WHERE id=? UNION ALL SELECT r.id,t.depth+1 FROM region r JOIN tree t ON r.parent_id=t.id) UPDATE region r JOIN tree t ON t.id=r.id JOIN audit_scope s ON s.id=r.id SET r.depth=t.depth`,
                    [job.country_id],
                );
                await db.query(
                    'UPDATE region r JOIN audit_scope s ON s.id=r.id LEFT JOIN (SELECT DISTINCT parent_id FROM region WHERE parent_id IS NOT NULL) c ON c.parent_id=r.id SET r.has_children=(c.parent_id IS NOT NULL)',
                );
                await db.query(
                    "INSERT INTO region_search(region_id,parent_id,search_text) SELECT r.id,r.parent_id,CONCAT_WS(' ',r.name_cn,r.name_en,r.name_local,r.name_pinyin,r.name_jianpin,r.code) FROM region r JOIN audit_scope s ON s.id=r.id ON DUPLICATE KEY UPDATE parent_id=VALUES(parent_id),search_text=VALUES(search_text)",
                );
                const recorded = await record(
                    db,
                    'overseas',
                    `${job.country_code} 海外同步`,
                    null,
                    true,
                );
                const images = await operationImages(db, recorded.operation_id);
                if (!publishing && images.length) {
                    await db.query('ROLLBACK TO SAVEPOINT overseas_preview');
                    const review = await saveReview(
                        db,
                        {
                            id: reviewId,
                            source: 'overseas',
                            scope: 3,
                            title: `${job.name_cn || job.country_code} · 海外同步`,
                            fingerprint,
                            summary,
                        },
                        images,
                    );
                    await db.execute(
                        "UPDATE region_overseas_job SET status='ready',snapshot_dir=?,summary=?,last_error=NULL WHERE country_id=?",
                        [
                            directory,
                            JSON.stringify({
                                ...summary,
                                ...review.summary,
                                review_id: reviewId,
                                fingerprint,
                            }),
                            job.country_id,
                        ],
                    );
                    await this.recordCheck(db, Number(job.country_id));
                    await recordGlobalVersion(db, globalBefore);
                    await db.commit();
                    return {
                        ...summary,
                        status: 'ready',
                        needs_review: Boolean(approval),
                    };
                }
                await db.execute(
                    'DELETE FROM region_change_log WHERE operation_id=?',
                    [recorded.operation_id],
                );
                if (images.length) {
                    version = await registerAuto(
                        db,
                        await nextVersion(db),
                        `${job.name_cn || job.country_code} 海外数据同步`,
                        digest(snapshot.manifest),
                        'overseas',
                        3,
                    );
                    await record(
                        db,
                        'overseas',
                        `${job.country_code} 海外同步`,
                        version,
                        true,
                    );
                    await db.execute(
                        'INSERT INTO data_version(scope,version,checksum) VALUES(3,?,?) ON DUPLICATE KEY UPDATE version=VALUES(version),checksum=VALUES(checksum)',
                        [version, digest(snapshot.manifest)],
                    );
                }
            }
            if (version && selection?.retire?.length) {
                for (const old of selection.retire) {
                    await db.execute(
                        "UPDATE region_overseas_conflict SET active=0,action='delete_local' WHERE country_id=? AND source_key=? AND fingerprint=?",
                        [job.country_id, old.key, old.fingerprint],
                    );
                }
            }
            const skipAssociations =
                !version &&
                (ignored.size > 0 ||
                    (geoPrimary &&
                        !plan.changes.length &&
                        !decisions.some((d: any) => d.active && d.action)) ||
                    (snapshot.manifest.cache_only &&
                        !decisions.some((d: any) => d.action)));
            for (const association of skipAssociations
                ? []
                : plan.associations) {
                const id =
                    typeof association.id === 'string'
                        ? references.get(association.id)
                        : association.id;
                if (!id) throw new Error('来源关联缺少节点 ID');
                const [[row]]: any = await db.execute(
                    'SELECT r.*,d.lat,d.lng FROM region r LEFT JOIN region_detail d ON d.region_id=r.id WHERE r.id=?',
                    [id],
                );
                const baseline = association.baseline || localView(row || {});
                const [[owner]]: any = await db.execute(
                    'SELECT country_id FROM region_overseas_link WHERE source=? AND external_id=?',
                    [association.record.source, association.record.external_id],
                );
                if (
                    owner &&
                    Number(owner.country_id) !== Number(job.country_id)
                )
                    throw new Error(
                        '来源编号已关联其他国家，需要先人工核对跨国迁移',
                    );
                await db.execute(
                    `INSERT INTO region_overseas_link(source,external_id,country_id,region_id,baseline,ignored_hash) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE region_id=VALUES(region_id),baseline=VALUES(baseline),ignored_hash=VALUES(ignored_hash)`,
                    [
                        association.record.source,
                        association.record.external_id,
                        job.country_id,
                        id,
                        JSON.stringify(baseline),
                        association.ignored,
                    ],
                );
            }
            if (version && selection) {
                await db.query(
                    'DELETE FROM region_overseas_proposal WHERE country_id=? AND source_key IN (?)',
                    [job.country_id, [...selectedKeys]],
                );
                for (const category of Object.keys(groups)) {
                    const remaining = proposals.filter(
                        (p) =>
                            p.category === category && !selectedKeys.has(p.key),
                    );
                    if (remaining.length)
                        groups[category] = {
                            count: remaining.length,
                            hash: reviewHash(
                                remaining.map((p) => p.fingerprint).sort(),
                            ),
                        };
                    else delete groups[category];
                }
                summary.changes -= selectedKeys.size;
                delete summary.selection;
            } else if (!partial)
                await db.execute(
                    'DELETE FROM region_overseas_proposal WHERE country_id=?',
                    [job.country_id],
                );
            const completedSchedule = await readSchedule(this.pool);
            const nextRun = nextOverseasSync(completedSchedule);
            await db.execute(
                `UPDATE region_overseas_job SET status=?,snapshot_dir=IF(?,snapshot_dir,NULL),source_versions=?,summary=?,last_error=NULL,release_version=COALESCE(?,release_version),next_run_at=? WHERE country_id=?`,
                [
                    plan.conflicts.length
                        ? 'conflicts'
                        : partial
                          ? 'suggestions'
                          : 'completed',
                    partial ? 1 : 0,
                    JSON.stringify(snapshot.manifest.sources),
                    JSON.stringify({ ...summary, version }),
                    version,
                    plan.conflicts.length
                        ? new Date(
                              Date.now() +
                                  completedSchedule.overseasRetryHours *
                                      3600000,
                          )
                        : Number.isFinite(nextRun.getTime())
                          ? nextRun
                          : new Date('9999-12-31T00:00:00Z'),
                    job.country_id,
                ],
            );
            if (!version)
                await saveReview(
                    db,
                    {
                        id: reviewId,
                        source: 'overseas',
                        scope: 3,
                        title: `${job.name_cn || job.country_code} · 海外同步`,
                        fingerprint,
                        summary,
                    },
                    [],
                );
            await completeReview(db, reviewId, version);
            if (version) await queueRelease(db, version);
            await this.recordCheck(db, Number(job.country_id));
            await recordGlobalVersion(db, globalBefore);
            await db.commit();
            await flushExports(this.pool).catch(console.error);
            return { ...summary, version, status: 'completed', partial };
        } catch (error) {
            await db.rollback();
            throw error;
        } finally {
            try {
                if (locked)
                    await db.query("SELECT RELEASE_LOCK('region-data-patch')");
            } finally {
                db.release();
            }
        }
    }
}
