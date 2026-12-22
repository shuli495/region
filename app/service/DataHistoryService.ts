import {
    GLOBAL_VERSION_SCHEMA,
    readVersionState,
    recordGlobalVersion,
    globalVersionPage,
    setupGlobalVersionSchema,
} from './GlobalVersion';
import { regionDescriptions } from './ConflictReview';
import {
    REVIEW_SCHEMA,
    reviewHash,
    reviewImages,
    operationImages,
    mergeReviewImages,
    saveReview,
    completeReview,
    parseReview,
    type ReviewImage,
} from './ChangeReview';
import { createHash, randomUUID } from 'node:crypto';
import { Pool, PoolConnection } from 'mysql2/promise';
import { FILE_SCHEMA, queueRelease, flushExports } from './DataFiles';

export const HISTORY_SCHEMA = [
    GLOBAL_VERSION_SCHEMA,
    ...FILE_SCHEMA,
    ...REVIEW_SCHEMA,
    `CREATE TABLE IF NOT EXISTS region_data_release (
        version INT UNSIGNED PRIMARY KEY, scope TINYINT NOT NULL DEFAULT 2,
        title VARCHAR(255) NOT NULL, source VARCHAR(16) NOT NULL,
        status VARCHAR(16) NOT NULL, parent_version INT UNSIGNED NULL,
        parent_checksum CHAR(64) NULL, checksum CHAR(64) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        applied_at TIMESTAMP NULL, rolled_back_at TIMESTAMP NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_change_log (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        operation_id CHAR(36) NOT NULL, release_version INT UNSIGNED NULL,
        source VARCHAR(16) NOT NULL, reason VARCHAR(255) NOT NULL,
        table_name VARCHAR(32) NOT NULL, row_id INT UNSIGNED NOT NULL,
        before_data JSON NULL, after_data JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        KEY version_idx (release_version,id), KEY operation_idx (operation_id,id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];
const TABLES = {
    region: [
        'id',
        'parent_id',
        'code',
        'level_type',
        'depth',
        'has_children',
        'name_cn',
        'name_en',
        'name_local',
        'name_pinyin',
        'name_jianpin',
    ],
    region_detail: [
        'region_id',
        'region_code',
        'phone_code',
        'zone',
        'utc',
        'lng',
        'lat',
        'capital',
        'osm_id',
        'geo_names_id',
    ],
    region_search: ['region_id', 'parent_id', 'search_text'],
};
const parse = (value: any) =>
    typeof value === 'string' ? JSON.parse(value) : value;
const TEXT_COLUMNS = new Set([
    'code',
    'name_cn',
    'name_en',
    'name_local',
    'name_pinyin',
    'name_jianpin',
    'region_code',
    'phone_code',
    'utc',
    'osm_id',
    'search_text',
]);
function json(alias: string, columns: string[]) {
    return `JSON_OBJECT(${columns.map((c) => `'${c}',${alias}.\`${c}\``).join(',')})`;
}
const hash = (value: any) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function positive(value: any) {
    if (!Number.isSafeInteger(value) || value < 1)
        throw new Error('ID或版本号必须为正整数');
    return value;
}

/** 只能在调用者的业务事务中使用；临时表DDL不会隐式提交事务。 */
export async function capture(db: PoolConnection, ids?: number[]) {
    await db.query('DROP TEMPORARY TABLE IF EXISTS audit_scope');
    await db.query(
        'CREATE TEMPORARY TABLE audit_scope (id INT UNSIGNED PRIMARY KEY)',
    );
    if (ids)
        for (let i = 0; i < ids.length; i += 1000)
            await db.query('INSERT IGNORE INTO audit_scope VALUES ?', [
                ids.slice(i, i + 1000).map((id) => [id]),
            ]);
    for (const [table, columns] of Object.entries(TABLES)) {
        await db.query(`DROP TEMPORARY TABLE IF EXISTS audit_${table}`);
        // CTAS只复制列，不继承业务表的自定义TABLESPACE。
        await db.query(
            `CREATE TEMPORARY TABLE audit_${table} (${columns[0]} INT UNSIGNED NOT NULL PRIMARY KEY) ENGINE=InnoDB AS SELECT * FROM ${table} WHERE 0`,
        );
        await db.query(
            `INSERT INTO audit_${table} SELECT t.* FROM ${table} t ${ids ? `JOIN audit_scope s ON s.id=t.${columns[0]}` : ''}`,
        );
    }
}
export async function record(
    db: PoolConnection,
    source: string,
    reason: string,
    version: number | null,
    scoped = false,
) {
    const operation = randomUUID();
    for (const [table, columns] of Object.entries(TABLES)) {
        const key = columns[0];
        const different = columns
            .slice(1)
            .map((c) =>
                TEXT_COLUMNS.has(c)
                    ? `NOT(CAST(b.\`${c}\` AS BINARY) <=> CAST(a.\`${c}\` AS BINARY))`
                    : `NOT(b.\`${c}\` <=> a.\`${c}\`)`,
            )
            .join(' OR ');
        await db.execute(
            `INSERT INTO region_change_log(operation_id,release_version,source,reason,table_name,row_id,before_data,after_data)
            SELECT ?,?,?,?,?,b.${key},${json('b', columns)},IF(a.${key} IS NULL,NULL,${json('a', columns)})
            FROM audit_${table} b LEFT JOIN ${table} a ON a.${key}=b.${key}
            WHERE a.${key} IS NULL OR ${different}`,
            [operation, version, source, reason, table],
        );
        await db.execute(
            `INSERT INTO region_change_log(operation_id,release_version,source,reason,table_name,row_id,before_data,after_data)
            SELECT ?,?,?,?,?,a.${key},NULL,${json('a', columns)} FROM ${table} a
            ${scoped ? `JOIN audit_scope s ON s.id=a.${key}` : ''}
            LEFT JOIN audit_${table} b ON b.${key}=a.${key} WHERE b.${key} IS NULL`,
            [operation, version, source, reason, table],
        );
    }
    const [[count]]: any = await db.execute(
        'SELECT COUNT(*) AS n FROM region_change_log WHERE operation_id=?',
        [operation],
    );
    return { operation_id: operation, changes: Number(count.n) };
}
export async function assertClean(db: PoolConnection, scope = 2) {
    const [[pending]]: any = await db.execute(
        "SELECT (SELECT COUNT(*) FROM region_change_log WHERE release_version IS NULL AND ?=2)+(SELECT COUNT(*) FROM region_data_release WHERE status='draft' AND scope=?) AS n",
        [scope, scope],
    );
    if (Number(pending.n))
        throw new Error('存在未归档修改或草稿版本，请先归档发布');
}
export async function nextVersion(db: PoolConnection, preferred = 0) {
    const [[max]]: any = await db.query(
        'SELECT GREATEST(COALESCE((SELECT MAX(version) FROM region_data_release),0),COALESCE((SELECT MAX(version) FROM data_version),0)) AS n',
    );
    const today =
        Number(
            new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Asia/Shanghai',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
            })
                .format(new Date())
                .replaceAll('-', ''),
        ) * 100;
    const next =
        preferred > Number(max.n)
            ? preferred
            : Math.max(today, Number(max.n) + 1);
    if (next > 4294967295) throw new Error('版本号超出INT范围');
    return next;
}
export async function registerAuto(
    db: PoolConnection,
    preferred: number,
    title: string,
    checksum: string,
    source = 'mca',
    scope = 2,
) {
    await assertClean(db, scope);
    const [[parent]]: any = await db.execute(
        'SELECT version,checksum FROM data_version WHERE scope=?',
        [scope],
    );
    // 同步任务版本已被预留；只需超过当前发布版本和已有历史版本。
    const [[used]]: any = await db.execute(
        'SELECT version FROM region_data_release WHERE version=?',
        [preferred],
    );
    const version =
        !used && preferred > Number(parent?.version || 0)
            ? preferred
            : await nextVersion(db);
    await db.execute(
        "INSERT INTO region_data_release(version,title,source,status,parent_version,parent_checksum,checksum,applied_at,scope) VALUES(?,?,?,'applied',?,?,?,CURRENT_TIMESTAMP,?)",
        [
            version,
            title,
            source,
            parent?.version ?? null,
            parent?.checksum ?? null,
            checksum,
            scope,
        ],
    );
    return version;
}

export class DataHistoryService {
    constructor(private pool: Pool) {}
    async setup() {
        for (const sql of HISTORY_SCHEMA) await this.pool.query(sql);
        await setupGlobalVersionSchema(this.pool);
    }
    async releases(query: any = {}) {
        if (query.timeline === 'true')
            return globalVersionPage(this.pool, query);
        const [rows] = await this.pool.query(
            `SELECT r.*,CASE
                WHEN r.status='applied' AND EXISTS(SELECT 1 FROM data_version v WHERE v.scope=r.scope AND v.version=r.version)
                THEN (SELECT MAX(g.version) FROM region_global_version g WHERE g.status='applied')
                ELSE (SELECT MAX(g.version) FROM region_global_version g WHERE g.release_version=r.version)
             END AS global_version FROM region_data_release r ORDER BY r.version DESC LIMIT 100`,
        );
        return rows;
    }
    async changes(query: any = {}) {
        const where: string[] = [];
        const params: any[] = [];
        if (query.version !== undefined) {
            where.push('release_version=?');
            params.push(positive(Number(query.version)));
        }
        if (query.unassigned === 'true') where.push('release_version IS NULL');
        if (query.operation_id) {
            where.push('operation_id=?');
            params.push(String(query.operation_id));
        }
        const after = Number(query.after_id || 0),
            limit = Number(query.limit || 100);
        if (
            !Number.isSafeInteger(after) ||
            after < 0 ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 1000
        )
            throw new Error('分页参数错误');
        if (query.grouped === 'true') {
            const condition = [...where, "table_name<>'region_search'"].join(
                ' AND ',
            );
            const [groups]: any = await this.pool.execute(
                `SELECT operation_id,row_id,MIN(id) AS first_id FROM region_change_log WHERE ${condition} GROUP BY operation_id,row_id HAVING first_id>? ORDER BY first_id LIMIT ${limit + 1}`,
                [...params, after],
            );
            const chosen = groups.slice(0, limit),
                records: any[] = [];
            if (chosen.length) {
                const [logs]: any = await this.pool.query(
                    `SELECT * FROM region_change_log WHERE table_name<>'region_search' AND (${chosen.map(() => '(operation_id=? AND row_id=?)').join(' OR ')}) ORDER BY id`,
                    chosen.flatMap((g: any) => [g.operation_id, g.row_id]),
                );
                const countryCode = (row: any): string | null =>
                    row.source === 'overseas'
                        ? /^([A-Z]{2}) 海外同步$/.exec(row.reason)?.[1] || null
                        : row.source === 'mca'
                          ? 'CN'
                          : null;
                const codes = [
                    ...new Set(logs.map(countryCode).filter(Boolean)),
                ];
                const [countries]: any = codes.length
                    ? await this.pool.query(
                          'SELECT name_local AS code,name_cn,name_en FROM region WHERE level_type=210 AND name_local IN (?)',
                          [codes],
                      )
                    : [[]];
                const countriesByCode = new Map<string, any>(
                    countries.map((country: any) => [country.code, country]),
                );
                for (const group of chosen) {
                    const parts = logs.filter(
                        (l: any) =>
                            l.operation_id === group.operation_id &&
                            Number(l.row_id) === Number(group.row_id),
                    );
                    const regionChanges = parts.filter(
                        (part: any) => part.table_name === 'region',
                    );
                    const operationType = !regionChanges.length
                        ? 'update'
                        : parse(regionChanges[0].before_data) === null
                          ? 'create'
                          : parse(regionChanges.at(-1).after_data) === null
                            ? 'delete'
                            : 'update';
                    const before = Object.assign(
                            {},
                            ...parts.map((p: any) => parse(p.before_data)),
                        ),
                        after = Object.assign(
                            {},
                            ...parts.map((p: any) => parse(p.after_data)),
                        );
                    const node =
                        after.name_cn ||
                        after.name_en ||
                        after.name_local ||
                        before.name_cn ||
                        before.name_en ||
                        before.name_local;
                    const code = countryCode(parts[0]);
                    records.push({
                        ...parts[0],
                        operation_type: operationType,
                        country: code
                            ? { code, ...countriesByCode.get(code) }
                            : null,
                        id: group.first_id,
                        display_name: node || String(group.row_id),
                        before_data: before,
                        after_data: after,
                    });
                }
            }
            return {
                records,
                has_more: groups.length > limit,
                next_after_id:
                    groups.length > limit
                        ? Number(chosen.at(-1).first_id)
                        : null,
            };
        }
        where.push('id>?');
        params.push(after);
        const [rows]: any = await this.pool.execute(
            `SELECT * FROM region_change_log WHERE ${where.join(' AND ')} ORDER BY id LIMIT ${limit + 1}`,
            params,
        );
        return {
            records: rows.slice(0, limit),
            has_more: rows.length > limit,
            next_after_id: rows.length > limit ? rows[limit - 1].id : null,
        };
    }
    async locked<T>(action: (db: PoolConnection) => Promise<T>) {
        const db = await this.pool.getConnection();
        let lock = false;
        try {
            const [[r]]: any = await db.query(
                "SELECT GET_LOCK('region-data-patch',0) AS acquired",
            );
            if (Number(r.acquired) !== 1)
                throw new Error('其他更新正在运行，请稍后重试');
            lock = true;
            await db.beginTransaction();
            const before = await readVersionState(db);
            const result = await action(db);
            await recordGlobalVersion(db, before);
            await db.commit();
            return result;
        } catch (e) {
            await db.rollback();
            throw e;
        } finally {
            try {
                if (lock)
                    await db.query("SELECT RELEASE_LOCK('region-data-patch')");
            } finally {
                db.release();
            }
        }
    }
    async create(title: string, operations: string[] = []) {
        if (!Array.isArray(operations))
            throw new Error('operation_ids必须是数组');
        if (typeof title !== 'string' || !title.trim() || title.length > 255)
            throw new Error('版本标题错误');
        return this.locked(async (db) => {
            const [[draft]]: any = await db.query(
                "SELECT version FROM region_data_release WHERE status='draft' LIMIT 1",
            );
            if (draft)
                throw new Error(
                    `已有草稿版本 ${draft.version}，请向该版本关联修改`,
                );
            const version = await nextVersion(db);
            const [[parent]]: any = await db.query(
                'SELECT version,checksum FROM data_version WHERE scope=2',
            );
            await db.execute(
                "INSERT INTO region_data_release(version,title,source,status,parent_version,parent_checksum) VALUES(?,?,'manual','draft',?,?)",
                [
                    version,
                    title.trim(),
                    parent?.version ?? null,
                    parent?.checksum ?? null,
                ],
            );
            if (operations.length) await this.attachIn(db, version, operations);
            return { version, status: 'draft' };
        });
    }
    private async attachIn(
        db: PoolConnection,
        version: number,
        operations: string[],
    ) {
        positive(version);
        if (
            !Array.isArray(operations) ||
            !operations.length ||
            operations.length > 100 ||
            new Set(operations).size !== operations.length ||
            operations.some(
                (id) => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id),
            )
        )
            throw new Error('operation_ids参数错误');
        const [[release]]: any = await db.execute(
            'SELECT status FROM region_data_release WHERE version=?',
            [version],
        );
        if (release?.status !== 'draft') throw new Error('只能关联到草稿版本');
        for (const operation of operations) {
            const [records]: any = await db.execute(
                'SELECT release_version FROM region_change_log WHERE operation_id=?',
                [operation],
            );
            if (
                !records.length ||
                records.some(
                    (r: any) =>
                        r.release_version !== null &&
                        Number(r.release_version) !== version,
                )
            )
                throw new Error(`修改操作不存在或已关联其他版本: ${operation}`);
            await db.execute(
                'UPDATE region_change_log SET release_version=? WHERE operation_id=?',
                [version, operation],
            );
        }
    }
    async attach(version: number, operations: string[]) {
        return this.locked(async (db) => {
            await this.attachIn(db, version, operations);
            return { version };
        });
    }
    async publish(version: number) {
        positive(version);
        const result = await this.locked(async (db) => {
            const [[release]]: any = await db.execute(
                'SELECT * FROM region_data_release WHERE version=?',
                [version],
            );
            const [[current]]: any = await db.query(
                'SELECT version FROM data_version WHERE scope=2',
            );
            if (release?.status === 'applied' && current?.version === version)
                return { version, status: 'applied' };
            if (release?.status !== 'draft')
                throw new Error('只能发布草稿版本');
            if ((current?.version ?? null) !== release.parent_version)
                throw new Error('当前版本已变化，不能发布该草稿');
            const [[pending]]: any = await db.query(
                'SELECT COUNT(*) AS n FROM region_change_log WHERE release_version IS NULL',
            );
            if (Number(pending.n))
                throw new Error(
                    '仍有未关联修改，请先全部关联到草稿，避免形成不完整版本',
                );
            const records = await this.readChanges(db, version);
            if (!records.length) throw new Error('版本没有修改记录');
            await this.checkImages(db, records, 'after');
            const checksum = hash(records);
            await db.execute(
                "UPDATE region_data_release SET status='applied',checksum=?,applied_at=CURRENT_TIMESTAMP WHERE version=?",
                [checksum, version],
            );
            await this.setCurrent(db, version, checksum);
            await queueRelease(db, version);
            return { version, status: 'applied' };
        });
        await flushExports(this.pool).catch(console.error);
        return result;
    }
    private async readChanges(db: PoolConnection, version: number) {
        const [rows]: any = await db.execute(
            'SELECT * FROM region_change_log WHERE release_version=? ORDER BY id',
            [version],
        );
        const merged = new Map<string, any>();
        for (const row of rows) {
            const key = `${row.table_name}:${row.row_id}`;
            const prev = merged.get(key);
            merged.set(key, {
                table: row.table_name,
                id: row.row_id,
                before: prev ? prev.before : parse(row.before_data),
                after: parse(row.after_data),
            });
        }
        return [...merged.values()];
    }
    async checkImages(
        db: PoolConnection,
        images: any[],
        side: 'before' | 'after',
    ) {
        for (const table of new Set(images.map((i) => i.table))) {
            const columns = TABLES[table as keyof typeof TABLES];
            if (!columns) throw new Error('修改记录表名错误');
            const items = images.filter((i) => i.table === table);
            for (let n = 0; n < items.length; n += 1000) {
                const batch = items.slice(n, n + 1000);
                const [rows]: any = await db.query(
                    `SELECT ${json('t', columns)} AS image FROM ${table} t WHERE ${columns[0]} IN (?)`,
                    [batch.map((i) => i.id)],
                );
                const current = new Map<number, any>(
                    rows.map((r: any) => {
                        const image = parse(r.image);
                        return [Number(image[columns[0]]), image];
                    }),
                );
                for (const item of batch) {
                    const actual = current.get(Number(item.id)) || null;
                    const expected = item[side];
                    // MySQL JSON can round a DOUBLE by a few units in its last place.
                    if (table === 'region_detail' && actual && expected) {
                        for (const key of ['lat', 'lng']) {
                            const a = actual[key],
                                b = expected[key];
                            if (
                                typeof a === 'number' &&
                                typeof b === 'number' &&
                                Math.abs(a - b) <=
                                    8 *
                                        Number.EPSILON *
                                        Math.max(1, Math.abs(a), Math.abs(b))
                            )
                                actual[key] = b;
                        }
                    }
                    if (reviewHash(actual) !== reviewHash(expected))
                        throw new Error(
                            `数据已变化，不能覆盖: ${table}/${item.id}`,
                        );
                }
            }
        }
    }
    private async setCurrent(
        db: PoolConnection,
        version: number | null,
        checksum: string | null,
        scope = 2,
    ) {
        if (version === null)
            await db.execute('DELETE FROM data_version WHERE scope=?', [scope]);
        else
            await db.execute(
                'INSERT INTO data_version(scope,version,checksum) VALUES(?,?,?) ON DUPLICATE KEY UPDATE version=VALUES(version),checksum=VALUES(checksum)',
                [scope, version, checksum],
            );
    }
    async applyImages(
        db: PoolConnection,
        images: ReviewImage[],
        side: 'before' | 'after',
    ) {
        // 先移除所有受影响行，支持同一次版本中的代码交换，随后按原ID恢复。
        for (const table of ['region_search', 'region_detail', 'region']) {
            const ids = images
                .filter((i) => i.table === table)
                .map((i) => i.id);
            for (let i = 0; i < ids.length; i += 1000)
                await db.query(
                    `DELETE FROM ${table} WHERE ${TABLES[table as keyof typeof TABLES][0]} IN (?)`,
                    [ids.slice(i, i + 1000)],
                );
        }
        for (const table of Object.keys(TABLES))
            for (const item of images.filter((i) => i.table === table)) {
                const image = item[side];
                if (image === null) continue;
                const columns = TABLES[table as keyof typeof TABLES];
                await db.execute(
                    `INSERT INTO ${table} (${columns.map((c) => `\`${c}\``).join(',')}) VALUES(${columns.map(() => '?').join(',')})`,
                    columns.map((c) => image[c]),
                );
            }
    }
    async replay(version: number, direction: 'rollback' | 'apply') {
        positive(version);
        return this.locked(async (db) => {
            const [[release]]: any = await db.execute(
                'SELECT * FROM region_data_release WHERE version=?',
                [version],
            );
            if (!release) throw new Error('该版本没有修改历史，无法回退或重放');
            if (release.source === 'edition')
                throw new Error('请在数据包中整体回退或重放');
            await assertClean(db, Number(release.scope));
            const [[pendingReview]]: any = await db.execute(
                "SELECT COUNT(*) AS n FROM region_change_review WHERE status='ready' AND scope=?",
                [release.scope],
            );
            if (Number(pendingReview.n))
                throw new Error('存在待发布修改，请先发布或放弃，再回退版本');
            const [[current]]: any = await db.execute(
                'SELECT version FROM data_version WHERE scope=?',
                [release.scope],
            );
            const rollback = direction === 'rollback';
            if (
                rollback
                    ? release.status !== 'applied' ||
                      current?.version !== version
                    : release.status !== 'rolled_back' ||
                      (current?.version ?? null) !== release.parent_version
            )
                throw new Error('只能回退当前版本，或从对应父版本重新应用');
            const images = await this.readChanges(db, version);
            await this.checkImages(db, images, rollback ? 'after' : 'before');
            await this.applyImages(db, images, rollback ? 'before' : 'after');
            const [[orphans]]: any = await db.query(
                'SELECT COUNT(*) AS n FROM region r LEFT JOIN region p ON p.id=r.parent_id WHERE r.parent_id IS NOT NULL AND p.id IS NULL',
            );
            if (Number(orphans.n)) throw new Error('回放将产生缺失父节点');
            await this.setCurrent(
                db,
                rollback ? release.parent_version : version,
                rollback ? release.parent_checksum : release.checksum,
                Number(release.scope),
            );
            await db.execute(
                `UPDATE region_data_release SET status=?,${rollback ? 'rolled_back_at' : 'applied_at'}=CURRENT_TIMESTAMP WHERE version=?`,
                [rollback ? 'rolled_back' : 'applied', version],
            );
            return { version, status: rollback ? 'rolled_back' : 'applied' };
        });
    }
    async reviewNode(id: number) {
        positive(id);
        const [rows]: any = await this.pool.execute(
            "SELECT i.*,r.fingerprint FROM region_review_item i JOIN region_change_review r ON r.id=i.review_id WHERE r.source='manual' AND r.status='ready' AND i.row_id=? AND i.table_name<>'region_search' ORDER BY i.table_name",
            [id],
        );
        const fields: any = {};
        for (const row of rows) {
            if (row.table_name === 'region' && row.after_data === null)
                throw new Error(
                    '该地区已在待发布删除列表，请先放弃该批修改再编辑',
                );
            Object.assign(fields, parseReview(row.after_data));
        }
        const [ancestry]: any = await this.pool.execute(
            'WITH RECURSIVE tree AS (SELECT id,parent_id,name_cn,level_type FROM region WHERE id=? UNION ALL SELECT r.id,r.parent_id,r.name_cn,r.level_type FROM region r JOIN tree t ON r.id=t.parent_id) SELECT * FROM tree',
            [id],
        );
        if (!ancestry.length) throw new Error('节点不存在');
        const scope =
            ancestry[0].level_type < 300
                ? 1
                : ancestry.some(
                        (r: any) => r.name_cn === '中国' && r.level_type < 300,
                    )
                  ? 2
                  : 3;
        const [[review]]: any = await this.pool.execute(
            "SELECT fingerprint FROM region_change_review WHERE id=? AND status='ready'",
            [`manual:${scope}`],
        );
        return { fields, pending_fingerprint: review?.fingerprint || null };
    }
    async legacyStatus() {
        const [[row]]: any = await this.pool.query(
            "SELECT (SELECT COUNT(*) FROM region_change_log WHERE release_version IS NULL) AS unassigned,(SELECT COUNT(*) FROM region_data_release WHERE status='draft') AS drafts",
        );
        return row;
    }
    async archiveLegacy() {
        const [rows]: any = await this.pool.query(
            'SELECT DISTINCT operation_id FROM region_change_log WHERE release_version IS NULL',
        );
        const [[draft]]: any = await this.pool.query(
            "SELECT version FROM region_data_release WHERE status='draft' ORDER BY version LIMIT 1",
        );
        if (!draft && !rows.length) return { status: 'completed' };
        const release = draft || (await this.create('历史已生效修改归档'));
        for (let n = 0; n < rows.length; n += 100)
            await this.attach(
                release.version,
                rows.slice(n, n + 100).map((r: any) => r.operation_id),
            );
        return this.publish(release.version);
    }
    async reviews() {
        const [rows]: any = await this.pool.query(
            "SELECT * FROM region_change_review WHERE status='ready' ORDER BY updated_at DESC",
        );
        return rows.map((r: any) => ({
            ...r,
            summary: parseReview(r.summary),
        }));
    }
    async review(query: any) {
        if (typeof query.id !== 'string' || query.id.length > 96)
            throw new Error('待发布批次错误');
        const [[review]]: any = await this.pool.execute(
            'SELECT * FROM region_change_review WHERE id=?',
            [query.id],
        );
        if (!review) throw new Error('待发布批次不存在');
        const page = Number(query.page || 1),
            limit = 50;
        if (!Number.isSafeInteger(page) || page < 1)
            throw new Error('分页参数错误');
        const [[count]]: any = await this.pool.execute(
            "SELECT COUNT(DISTINCT row_id) AS n FROM region_review_item WHERE review_id=? AND table_name<>'region_search'",
            [query.id],
        );
        const [ids]: any = await this.pool.query(
            "SELECT DISTINCT row_id FROM region_review_item WHERE review_id=? AND table_name<>'region_search' ORDER BY row_id LIMIT ? OFFSET ?",
            [query.id, limit, (page - 1) * limit],
        );
        const [items]: any = ids.length
            ? await this.pool.query(
                  "SELECT i.*,r.name_cn,r.name_en,r.name_local,r.code FROM region_review_item i LEFT JOIN region r ON r.id=i.row_id WHERE i.review_id=? AND i.table_name<>'region_search' AND i.row_id IN (?) ORDER BY i.row_id,i.table_name",
                  [query.id, ids.map((r: any) => r.row_id)],
              )
            : [[]];
        const groups = new Map<number, any>();
        for (const row of items) {
            const item = groups.get(row.row_id) || {
                id: row.row_id,
                name: row.name_cn || row.name_en || row.name_local || row.code,
                before: {},
                after: {},
            };
            const before = parseReview(row.before_data),
                after = parseReview(row.after_data);
            Object.assign(item.before, before);
            Object.assign(item.after, after);
            if (row.table_name === 'region') {
                item.created = !before;
                item.deleted = !after;
                item.name ||=
                    (after || before)?.name_cn ||
                    (after || before)?.name_en ||
                    (after || before)?.name_local;
            }
            groups.set(row.row_id, item);
        }
        const descriptions = await regionDescriptions(
            this.pool,
            [...groups.values()].flatMap((r: any) => [
                Number(r.id),
                Number(r.before.parent_id),
                Number(r.after.parent_id),
            ]),
        );
        for (const r of groups.values()) {
            r.path = descriptions[r.id]?.path;
            for (const side of ['before', 'after']) {
                const parentId = r[side].parent_id;
                if (parentId && descriptions[parentId])
                    r[side].parent_id = descriptions[parentId].path;
                else if (parentId && side === 'after') {
                    const [[parent]]: any = await this.pool.execute(
                        "SELECT after_data FROM region_review_item WHERE review_id=? AND table_name='region' AND row_id=?",
                        [query.id, parentId],
                    );
                    const node = parseReview(parent?.after_data);
                    if (node)
                        r[side].parent_id =
                            `${node.name_cn || node.name_en || node.name_local || node.code} (#${parentId})`;
                }
            }
        }
        return {
            ...review,
            summary: parseReview(review.summary),
            records: [...groups.values()],
            page,
            total: Number(count.n),
            pages: Math.max(1, Math.ceil(Number(count.n) / limit)),
        };
    }
    async discardReview(id: string, fingerprint: string) {
        return this.locked(async (db) => {
            const [[r]]: any = await db.execute(
                "SELECT * FROM region_change_review WHERE id=? AND source='manual' AND status='ready'",
                [id],
            );
            if (!r || r.fingerprint !== fingerprint)
                throw new Error('待发布修改已变化，请刷新');
            await db.execute(
                "UPDATE region_change_review SET status='discarded' WHERE id=?",
                [id],
            );
            return { discarded: true };
        });
    }
    async publishReview(id: string, fingerprint: string) {
        const result = await this.locked(async (db) => {
            const [[r]]: any = await db.execute(
                "SELECT * FROM region_change_review WHERE id=? AND source='manual'",
                [id],
            );
            if (!r || r.fingerprint !== fingerprint)
                throw new Error('待发布修改已变化，请重新预览');
            if (r.status === 'completed')
                return { version: r.release_version, status: 'completed' };
            if (r.status !== 'ready') throw new Error('修改已撤销');
            const images = await reviewImages(db, id);
            await this.checkImages(db, images, 'before');
            const guards = parseReview(r.summary).guards || [];
            for (const guard of guards) {
                const [[current]]: any = await db.execute(
                    'SELECT id,parent_id,name_cn,level_type FROM region WHERE id=?',
                    [guard.id],
                );
                if (reviewHash(current || null) !== reviewHash(guard))
                    throw new Error('区划归属或名称已变化，请重新核对修改');
            }
            await assertClean(db, Number(r.scope));
            if (!images.length) {
                await completeReview(db, id, null);
                return { version: null, status: 'completed' };
            }
            await this.applyImages(db, images, 'after');
            const affected = [...new Set(images.map((i) => i.id))];
            for (let n = 0; n < affected.length; n += 1000) {
                const ids = affected.slice(n, n + 1000);
                const [[invalid]]: any = await db.query(
                    'SELECT COUNT(*) AS n FROM region r LEFT JOIN region p ON p.id=r.parent_id WHERE (r.id IN (?) OR r.parent_id IN (?)) AND r.parent_id IS NOT NULL AND (p.id IS NULL OR r.depth<>p.depth+1)',
                    [ids, ids],
                );
                if (Number(invalid.n))
                    throw new Error('父级或后代已变化，请重新核对修改');
            }
            const checksum = reviewHash(images);
            const version = await registerAuto(
                db,
                await nextVersion(db),
                r.title,
                checksum,
                'manual',
                Number(r.scope),
            );
            const operation = randomUUID();
            for (let n = 0; n < images.length; n += 500)
                await db.query(
                    'INSERT INTO region_change_log(operation_id,release_version,source,reason,table_name,row_id,before_data,after_data) VALUES ?',
                    [
                        images
                            .slice(n, n + 500)
                            .map((i) => [
                                operation,
                                version,
                                'manual',
                                parseReview(r.summary).reason || r.title,
                                i.table,
                                i.id,
                                i.before === null
                                    ? null
                                    : JSON.stringify(i.before),
                                i.after === null
                                    ? null
                                    : JSON.stringify(i.after),
                            ]),
                    ],
                );
            await this.setCurrent(db, version, checksum, Number(r.scope));
            await completeReview(db, id, version);
            await queueRelease(db, version);
            return { version, status: 'completed' };
        });
        await flushExports(this.pool).catch(console.error);
        return result;
    }
    async edit(input: any) {
        if (
            !input ||
            !['create', 'update', 'delete'].includes(input.action) ||
            typeof input.reason !== 'string' ||
            !input.reason.trim() ||
            input.reason.length > 255
        )
            throw new Error('action或reason参数错误');
        const fields = input.fields || {};
        if (typeof fields !== 'object' || Array.isArray(fields))
            throw new Error('fields参数错误');
        const names: Record<string, number> = {
            name_cn: 64,
            name_en: 128,
            name_local: 128,
            name_pinyin: 128,
            name_jianpin: 64,
        };
        for (const [key, value] of Object.entries(fields)) {
            if (Object.hasOwn(names, key)) {
                if (
                    value !== null &&
                    (typeof value !== 'string' || value.length > names[key])
                )
                    throw new Error(`字段错误: ${key}`);
                if (key === 'name_cn' && (!value || typeof value !== 'string'))
                    throw new Error('名称不能为空');
            } else if (key === 'code') {
                if (
                    typeof value !== 'string' ||
                    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/.test(value)
                )
                    throw new Error('代码须为1至32位字母、数字或 . _ : -');
            } else if (key === 'parent_id') positive(value);
            else if (key === 'level_type') {
                if (
                    !Number.isInteger(value) ||
                    ![
                        110, 210, 310, 320, 410, 420, 510, 520, 530, 540, 610,
                        620, 630, 640, 650, 660, 670, 710, 720, 730, 740, 750,
                        760, 770, 780, 790, 810, 820,
                    ].includes(Number(value))
                )
                    throw new Error('level_type错误');
            } else throw new Error(`不允许修改字段: ${key}`);
        }
        const detail = input.detail;
        if (detail !== undefined && detail !== null) {
            if (typeof detail !== 'object' || Array.isArray(detail))
                throw new Error('detail参数错误');
            for (const [key, value] of Object.entries(detail)) {
                if (!TABLES.region_detail.slice(1).includes(key))
                    throw new Error(`详情字段错误: ${key}`);
                if (value === null) {
                    if (key === 'capital') throw new Error('capital不能为null');
                    continue;
                }
                if (['lng', 'lat'].includes(key)) {
                    if (
                        typeof value !== 'number' ||
                        !Number.isFinite(value) ||
                        Math.abs(value) > (key === 'lng' ? 180 : 90)
                    )
                        throw new Error(`坐标错误: ${key}`);
                } else if (['capital', 'zone', 'geo_names_id'].includes(key)) {
                    if (
                        !Number.isInteger(value) ||
                        Number(value) < 0 ||
                        Number(value) >
                            (key === 'capital'
                                ? 1
                                : key === 'zone'
                                  ? 255
                                  : 4294967295)
                    )
                        throw new Error(`详情数值错误: ${key}`);
                } else if (
                    typeof value !== 'string' ||
                    value.length >
                        (key === 'utc' ? 6 : key === 'osm_id' ? 64 : 32)
                )
                    throw new Error(`详情文本错误: ${key}`);
            }
        }
        return this.locked(async (db) => {
            const target =
                input.action === 'create'
                    ? positive(fields.parent_id)
                    : positive(input.id);
            const [ancestry]: any = await db.execute(
                'WITH RECURSIVE tree AS (SELECT id,parent_id,name_cn,level_type FROM region WHERE id=? UNION ALL SELECT r.id,r.parent_id,r.name_cn,r.level_type FROM region r JOIN tree t ON r.id=t.parent_id) SELECT * FROM tree',
                [target],
            );
            if (!ancestry.length) throw new Error('节点不存在');
            const scope =
                input.action !== 'create' && ancestry[0].level_type < 300
                    ? 1
                    : ancestry.some(
                            (r: any) =>
                                r.name_cn === '中国' && r.level_type < 300,
                        )
                      ? 2
                      : 3;
            const reviewId = `manual:${scope}`;
            const [[pending]]: any = await db.execute(
                "SELECT * FROM region_change_review WHERE id=? AND status='ready'",
                [reviewId],
            );
            if (
                Object.hasOwn(input, 'draft_fingerprint') &&
                (input.draft_fingerprint ?? null) !==
                    (pending?.fingerprint ?? null)
            )
                throw new Error('待发布修改已被其他操作更新，请重新打开编辑');
            const previous = pending ? await reviewImages(db, reviewId) : [];
            const guards = new Map<number, any>(
                (pending ? parseReview(pending.summary).guards || [] : []).map(
                    (r: any) => [Number(r.id), r],
                ),
            );
            for (const r of ancestry)
                if (!guards.has(Number(r.id))) guards.set(Number(r.id), r);
            await this.checkImages(db, previous, 'before');
            await db.query('SAVEPOINT manual_preview');
            await this.applyImages(db, previous, 'after');
            let id: number = input.action === 'create' ? 0 : positive(input.id);
            let old: any = null;
            if (id) {
                const [[r]]: any = await db.execute(
                    'SELECT * FROM region WHERE id=?',
                    [id],
                );
                old = r;
                if (!old) throw new Error('节点不存在');
            }
            const nodeOnly =
                input.action === 'update' &&
                !Object.hasOwn(fields, 'parent_id');
            const updating = input.action === 'update';
            const parentId = fields.parent_id ?? old?.parent_id;
            if (parentId != null || !updating) positive(parentId);
            let ancestor = parentId,
                domestic = false;
            for (let i = 0; i < 20 && ancestor; i++) {
                if (ancestor === id) throw new Error('父级调整会形成循环');
                const [[p]]: any = await db.execute(
                    'SELECT id,parent_id,name_cn,level_type FROM region WHERE id=?',
                    [ancestor],
                );
                if (!p) throw new Error('父节点不存在');
                if (p.name_cn === '中国' && p.level_type < 300) {
                    domestic = true;
                    break;
                }
                ancestor = p.parent_id;
            }
            if (!updating && !domestic)
                throw new Error('当前修改入口仅支持中国区划(scope=2)');
            // 调整父级时还须确认原节点也属于中国，防止把海外数据混入中国日志。
            if (old && !updating) {
                let a = old.parent_id,
                    found = false;
                for (let i = 0; i < 20 && a; i++) {
                    const [[p]]: any = await db.execute(
                        'SELECT parent_id,name_cn,level_type FROM region WHERE id=?',
                        [a],
                    );
                    if (!p) break;
                    if (p.name_cn === '中国' && p.level_type < 300) {
                        found = true;
                        break;
                    }
                    a = p.parent_id;
                }
                if (!found) throw new Error('原节点不属于中国区划');
            }
            let descendants: any[] = [];
            if (id) {
                const [rows]: any = await db.execute(
                    nodeOnly
                        ? 'SELECT id,parent_id FROM region WHERE id=?'
                        : 'WITH RECURSIVE tree AS (SELECT id,parent_id FROM region WHERE id=? UNION ALL SELECT r.id,r.parent_id FROM region r JOIN tree ON r.parent_id=tree.id) SELECT * FROM tree',
                    [id],
                );
                descendants = rows;
            }
            if (
                input.action === 'delete' &&
                descendants.length > 1 &&
                input.cascade !== true
            )
                throw new Error('存在子节点，删除整个子树需显式 cascade=true');
            const ids = [
                ...new Set<number>([
                    ...(parentId ? [parentId] : []),
                    ...(old?.parent_id ? [old.parent_id] : []),
                    ...descendants.map((r) => r.id),
                ]),
            ];
            await capture(db, ids);
            if (input.action === 'create') {
                if (!fields.code || !fields.name_cn || !fields.level_type)
                    throw new Error(
                        '新增必须提供code、name_cn、level_type和parent_id',
                    );
                const [[parent]]: any = await db.execute(
                    'SELECT depth FROM region WHERE id=?',
                    [parentId],
                );
                const keys = Object.keys(fields);
                const [r]: any = await db.execute(
                    `INSERT INTO region(${keys.map((k) => `\`${k}\``).join(',')},depth,has_children) VALUES(${keys.map(() => '?').join(',')},?,0)`,
                    [...keys.map((k) => fields[k]), Number(parent.depth) + 1],
                );
                id = r.insertId;
                await db.execute('INSERT IGNORE INTO audit_scope VALUES(?)', [
                    id,
                ]);
            } else if (input.action === 'update') {
                const keys = Object.keys(fields);
                if (keys.length)
                    await db.execute(
                        `UPDATE region SET ${keys.map((k) => `\`${k}\`=?`).join(',')} WHERE id=?`,
                        [...keys.map((k) => fields[k]), id],
                    );
            } else {
                const deleted = descendants.map((r) => r.id);
                for (let i = 0; i < deleted.length; i += 1000)
                    for (const table of [
                        'region_search',
                        'region_detail',
                        'region',
                    ])
                        await db.query(
                            `DELETE FROM ${table} WHERE ${TABLES[table as keyof typeof TABLES][0]} IN (?)`,
                            [deleted.slice(i, i + 1000)],
                        );
            }
            if (input.action !== 'delete' && detail !== undefined) {
                if (detail === null)
                    await db.execute(
                        'DELETE FROM region_detail WHERE region_id=?',
                        [id],
                    );
                else if (Object.keys(detail).length) {
                    const keys = Object.keys(detail);
                    await db.execute(
                        `INSERT INTO region_detail(region_id,${keys.map((k) => `\`${k}\``).join(',')}) VALUES(?,${keys.map(() => '?').join(',')}) ON DUPLICATE KEY UPDATE ${keys.map((k) => `\`${k}\`=VALUES(\`${k}\`)`).join(',')}`,
                        [id, ...keys.map((k) => detail[k])],
                    );
                }
            }
            for (let i = 0; i < 20; i++) {
                const [r]: any = await db.query(
                    'UPDATE region c JOIN audit_scope s ON s.id=c.id JOIN region p ON p.id=c.parent_id SET c.depth=p.depth+1 WHERE c.depth<>p.depth+1',
                );
                if (!r.affectedRows) break;
                if (i === 19) throw new Error('层级深度未收敛');
            }
            await db.query('DROP TEMPORARY TABLE IF EXISTS audit_parents');
            await db.query(
                'CREATE TEMPORARY TABLE audit_parents (id INT UNSIGNED PRIMARY KEY)',
            );
            await db.query(
                'INSERT IGNORE INTO audit_parents SELECT r.parent_id FROM region r JOIN audit_scope s ON s.id=r.parent_id',
            );
            await db.query(
                'UPDATE region r JOIN audit_scope s ON s.id=r.id LEFT JOIN audit_parents p ON p.id=r.id SET r.has_children=(p.id IS NOT NULL)',
            );
            await db.query(
                "INSERT INTO region_search(region_id,parent_id,search_text) SELECT r.id,r.parent_id,CONCAT_WS(' ',r.name_cn,r.name_en,r.name_local,r.name_pinyin,r.name_jianpin,r.code) FROM region r JOIN audit_scope s ON s.id=r.id ON DUPLICATE KEY UPDATE parent_id=VALUES(parent_id),search_text=VALUES(search_text)",
            );
            const recorded = await record(
                db,
                'manual',
                input.reason.trim(),
                null,
                true,
            );
            const images = mergeReviewImages(
                previous,
                await operationImages(db, recorded.operation_id),
            );
            await db.query('ROLLBACK TO SAVEPOINT manual_preview');
            const review = await saveReview(
                db,
                {
                    id: reviewId,
                    source: 'manual',
                    scope,
                    title: '手动修改',
                    fingerprint: reviewHash([images, input.reason]),
                    summary: {
                        reason: input.reason.trim(),
                        guards: [...guards.values()],
                    },
                },
                images,
            );
            return { id, changes: images.length, review, pending: true };
        });
    }
}
