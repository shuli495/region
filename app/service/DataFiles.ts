import { readVersionState, recordGlobalVersion } from './GlobalVersion';
import { createHash } from 'node:crypto';
// Load runtime filesystem helpers without tracing arbitrary user-configured directories.
// Shipped data files are included explicitly by next.config.ts.
const { createReadStream, createWriteStream } = process.getBuiltinModule('fs');
const { mkdir, readFile, readdir, rename, writeFile, stat } =
    process.getBuiltinModule('fs').promises;
const path = process.getBuiltinModule('path');
import { createGzip, createGunzip, gzipSync, gunzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import type { Pool, PoolConnection } from 'mysql2/promise';

export const FILE_SCHEMA = [
    `CREATE TABLE IF NOT EXISTS region_data_export (
        version INT UNSIGNED PRIMARY KEY,scope TINYINT NOT NULL,payload LONGBLOB NOT NULL,
        checksum CHAR(64) NOT NULL,exported_at TIMESTAMP NULL,last_error TEXT
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS region_package_receipt (
        scope TINYINT NOT NULL,version INT UNSIGNED NOT NULL,checksum CHAR(64) NOT NULL,
        release_version INT UNSIGNED NOT NULL,PRIMARY KEY(scope,version)
    ) ENGINE=InnoDB`,
];
export const REGION_COLUMNS = [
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
];
export const DETAIL_COLUMNS = [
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
];
const CORE_FIELDS = [
    'level_type',
    'name_cn',
    'name_en',
    'name_local',
    'name_pinyin',
    'name_jianpin',
];
const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
export const checksum = (value: string | Buffer) =>
    createHash('sha256').update(value).digest('hex');
export const fullDirectory = () =>
    process.env.REGION_FULL_DIRECTORY || path.join(process.cwd(), 'data/full');
export const packageDirectory = () =>
    process.env.REGION_PACKAGE_DIRECTORY ||
    path.join(process.cwd(), 'tmp/local-patches');
const portableFields = (r: any) =>
    Object.fromEntries(CORE_FIELDS.map((k) => [k, r[k] ?? null]));
export type PortableRow = {
    code: string;
    parent_code: string | null;
    fields: Record<string, any>;
    detail: Record<string, any> | null;
};
export type PortablePackage = {
    format: 'region-patch-v1';
    scope: number;
    version: number;
    parent_version: number | null;
    description: string;
    records: { before: PortableRow | null; after: PortableRow | null }[];
};
export type PackageEntry = {
    file: string;
    patch: PortablePackage;
    checksum: string;
};

/** Enqueued in the same transaction as the rows and release; filesystem publication can be retried. */
export async function queueRelease(db: PoolConnection, version: number) {
    const [[release]]: any = await db.execute(
        'SELECT * FROM region_data_release WHERE version=?',
        [version],
    );
    if (!release || release.status !== 'applied')
        throw new Error('只能导出已发布版本');
    const [logs]: any = await db.execute(
        "SELECT * FROM region_change_log WHERE release_version=? AND table_name IN('region','region_detail') ORDER BY id",
        [version],
    );
    const merged = new Map<number, any>();
    for (const log of logs) {
        const id = Number(log.row_id),
            item = merged.get(id) || {};
        const key = log.table_name === 'region' ? 'region' : 'detail';
        if (!item[key])
            item[key] = {
                before: parse(log.before_data),
                after: parse(log.after_data),
            };
        else item[key].after = parse(log.after_data);
        merged.set(id, item);
    }
    const current = new Map<number, any>(),
        details = new Map<number, any>();
    const ids = [...merged.keys()];
    for (let i = 0; i < ids.length; i += 1000) {
        const [rows]: any = await db.query(
            'SELECT * FROM region WHERE id IN (?)',
            [ids.slice(i, i + 1000)],
        );
        rows.forEach((r: any) => current.set(Number(r.id), r));
        const batchIds = ids.slice(i, i + 1000);
        const [d]: any = await db.execute(
            `SELECT * FROM region_detail WHERE region_id IN (${batchIds.map(() => '?').join(',')})`,
            batchIds,
        );
        d.forEach((r: any) => details.set(Number(r.region_id), r));
    }
    const parentIds = new Set<number>();
    for (const [id, item] of merged) {
        for (const r of [
            item.region?.before,
            item.region?.after,
            current.get(id),
        ])
            if (r?.parent_id) parentIds.add(Number(r.parent_id));
    }
    const parents = new Map<number, string>();
    const pids = [...parentIds];
    for (let i = 0; i < pids.length; i += 1000) {
        const [rows]: any = await db.query(
            'SELECT id,code FROM region WHERE id IN (?)',
            [pids.slice(i, i + 1000)],
        );
        rows.forEach((r: any) => parents.set(Number(r.id), r.code));
    }
    const image = (
        id: number,
        item: any,
        side: 'before' | 'after',
    ): PortableRow | null => {
        const r = item.region ? item.region[side] : current.get(id);
        if (!r) return null;
        const p = r.parent_id
            ? merged.get(Number(r.parent_id))?.region?.[side]?.code ||
              parents.get(Number(r.parent_id))
            : null;
        if (r.parent_id && !p) throw new Error('无法导出缺少父代码的修改');
        const d = item.detail ? item.detail[side] : details.get(id);
        return {
            code: r.code,
            parent_code: p || null,
            fields: portableFields(r),
            detail: d
                ? Object.fromEntries(
                      DETAIL_COLUMNS.slice(1).map((k) => [k, d[k] ?? null]),
                  )
                : null,
        };
    };
    const pack: PortablePackage = {
        format: 'region-patch-v1',
        scope: Number(release.scope),
        version: Number(version),
        parent_version: release.parent_version,
        description: release.title,
        records: [...merged].map(([id, item]) => ({
            before: image(id, item, 'before'),
            after: image(id, item, 'after'),
        })),
    };
    const payload = gzipSync(Buffer.from(JSON.stringify(pack) + '\n'));
    await db.execute(
        'INSERT INTO region_data_export(version,scope,payload,checksum) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE version=version',
        [version, release.scope, payload, checksum(payload)],
    );
}
export async function flushExports(pool: Pool) {
    if (process.env.REGION_EXPORT_ENABLED === 'false') return;
    const db = await pool.getConnection();
    let locked = false;
    try {
        const [[lock]]: any = await db.query(
            "SELECT GET_LOCK('region-data-export',0) AS acquired",
        );
        if (Number(lock.acquired) !== 1) return;
        locked = true;
        const [rows]: any = await db.query(
            "SELECT e.* FROM region_data_export e JOIN region_data_release r ON r.version=e.version WHERE e.exported_at IS NULL AND r.status='applied' ORDER BY e.version",
        );
        for (const row of rows) {
            try {
                const directory = path.join(
                    packageDirectory(),
                    String(row.scope),
                );
                await mkdir(/* turbopackIgnore: true */ directory, {
                    recursive: true,
                });
                const file = path.join(directory, `${row.version}.json.gz`);
                let existing: Buffer | undefined;
                try {
                    existing = await readFile(/* turbopackIgnore: true */ file);
                } catch (e: any) {
                    if (e.code !== 'ENOENT') throw e;
                }
                if (existing && checksum(existing) !== row.checksum)
                    throw new Error('同版本增量文件已存在且内容不同，不能覆盖');
                if (!existing) {
                    const temp = file + '.tmp';
                    await writeFile(
                        /* turbopackIgnore: true */ temp,
                        row.payload,
                    );
                    await rename(/* turbopackIgnore: true */ temp, file);
                }
                await db.execute(
                    'UPDATE region_data_export SET exported_at=CURRENT_TIMESTAMP,last_error=NULL WHERE version=?',
                    [row.version],
                );
            } catch (error: any) {
                await db.execute(
                    'UPDATE region_data_export SET last_error=? WHERE version=?',
                    [String(error.message).slice(0, 2000), row.version],
                );
                throw error;
            }
        }
    } finally {
        try {
            if (locked)
                await db.query("SELECT RELEASE_LOCK('region-data-export')");
        } finally {
            db.release();
        }
    }
}
function validRow(r: any) {
    if (
        !r ||
        typeof r !== 'object' ||
        typeof r.code !== 'string' ||
        !/^[A-Za-z0-9:/_-]{1,32}$/.test(r.code) ||
        (r.parent_code !== null &&
            (typeof r.parent_code !== 'string' ||
                !/^[A-Za-z0-9:/_-]{1,32}$/.test(r.parent_code))) ||
        !r.fields ||
        typeof r.fields !== 'object'
    )
        throw new Error('增量地区结构错误');
    if (
        !Number.isInteger(r.fields.level_type) ||
        r.fields.level_type < 100 ||
        r.fields.level_type > 899
    )
        throw new Error('增量层级错误');
    for (const [k, v] of Object.entries(r.fields))
        if (
            !CORE_FIELDS.includes(k) ||
            (k !== 'level_type' &&
                v !== null &&
                (typeof v !== 'string' ||
                    v.length >
                        (['name_cn', 'name_jianpin'].includes(k) ? 64 : 128)))
        )
            throw new Error('增量名称字段错误');
    if (r.detail !== null) {
        if (
            !r.detail ||
            typeof r.detail !== 'object' ||
            Array.isArray(r.detail)
        )
            throw new Error('增量详情错误');
        for (const [k, v] of Object.entries(r.detail)) {
            if (!DETAIL_COLUMNS.slice(1).includes(k))
                throw new Error('增量详情字段错误');
            if (v !== null) {
                if (['lat', 'lng'].includes(k)) {
                    if (typeof v !== 'number' || !Number.isFinite(v))
                        throw new Error('增量坐标错误');
                } else if (['capital', 'zone', 'geo_names_id'].includes(k)) {
                    if (
                        !Number.isInteger(v) ||
                        Number(v) < 0 ||
                        Number(v) >
                            (k === 'capital'
                                ? 1
                                : k === 'zone'
                                  ? 255
                                  : 4294967295)
                    )
                        throw new Error('增量数值错误');
                } else if (
                    typeof v !== 'string' ||
                    v.length > (k === 'utc' ? 6 : k === 'osm_id' ? 64 : 32)
                )
                    throw new Error('增量文本错误');
            }
        }
    }
}
export function validatePackage(p: any): asserts p is PortablePackage {
    if (
        p?.format !== 'region-patch-v1' ||
        ![2, 3].includes(p.scope) ||
        !Number.isInteger(p.version) ||
        p.version < 1 ||
        p.version > 4294967295 ||
        (p.parent_version !== null &&
            (!Number.isInteger(p.parent_version) ||
                p.parent_version < 0 ||
                p.parent_version >= p.version)) ||
        typeof p.description !== 'string' ||
        !p.description.length ||
        p.description.length > 255 ||
        !Array.isArray(p.records)
    )
        throw new Error('增量包格式错误');
    const before = new Set(),
        after = new Set();
    for (const item of p.records) {
        if (!item || (!item.before && !item.after))
            throw new Error('空增量记录');
        if (item.before) {
            validRow(item.before);
            if (before.has(item.before.code)) throw new Error('增量旧代码重复');
            before.add(item.before.code);
        }
        if (item.after) {
            validRow(item.after);
            for (const coordinate of ['lat', 'lng']) {
                const value = item.after.detail?.[coordinate];
                if (
                    value !== undefined &&
                    value !== null &&
                    value !== item.before?.detail?.[coordinate] &&
                    Math.abs(value) > (coordinate === 'lat' ? 90 : 180)
                )
                    throw new Error('增量新坐标错误');
            }
            if (after.has(item.after.code)) throw new Error('增量新代码重复');
            after.add(item.after.code);
        }
    }
}
export async function readPackages(
    versions = new Map<number, number>(),
): Promise<PackageEntry[]> {
    const entries: PackageEntry[] = [];
    for (const scope of [2, 3]) {
        const dir = path.join(packageDirectory(), String(scope));
        let names: string[];
        try {
            names = await readdir(dir);
        } catch (e: any) {
            if (e.code === 'ENOENT') continue;
            throw e;
        }
        for (const name of names.filter((n) => /^\d+\.json\.gz$/.test(n))) {
            const version = Number(name.split('.')[0]);
            if (version <= (versions.get(scope) || 0)) {
                entries.push({
                    file: `runtime/${scope}/${name}`,
                    patch: {
                        format: 'region-patch-v1',
                        scope,
                        version,
                        parent_version: null,
                        description: '本地版本已覆盖',
                        records: [],
                    },
                    checksum: '',
                });
                continue;
            }
            const bytes = await readFile(
                /* turbopackIgnore: true */ path.join(dir, name),
            );
            const patch = JSON.parse(gunzipSync(bytes).toString('utf8'));
            validatePackage(patch);
            if (
                patch.scope !== scope ||
                String(patch.version) !== name.split('.')[0]
            )
                throw new Error('增量包路径与版本不匹配');
            entries.push({
                file: `runtime/${scope}/${name}`,
                patch,
                checksum: checksum(bytes),
            });
        }
    }
    return entries.sort(
        (a, b) =>
            a.patch.version - b.patch.version || a.patch.scope - b.patch.scope,
    );
}
const stable = (v: any): string =>
    v === null
        ? 'null'
        : JSON.stringify(
              Object.fromEntries(
                  Object.keys(v)
                      .sort()
                      .map((k) => [
                          k,
                          v[k] && typeof v[k] === 'object'
                              ? JSON.parse(stable(v[k]))
                              : v[k],
                      ]),
              ),
          );
export async function applyPortableRows(
    db: PoolConnection,
    pack: PortablePackage,
    repair = true,
) {
    validatePackage(pack);
    const ids = new Map<string, number>(),
        targets = new Map<any, number>();
    for (const item of pack.records) {
        if (!item.before) continue;
        const [[r]]: any = await db.execute(
            'SELECT r.*,p.code AS parent_code FROM region r LEFT JOIN region p ON p.id=r.parent_id WHERE r.code=?',
            [item.before.code],
        );
        if (!r) throw new Error(`增量前置节点不存在: ${item.before.code}`);
        const [[d]]: any = await db.execute(
            'SELECT * FROM region_detail WHERE region_id=?',
            [r.id],
        );
        const image: PortableRow = {
            code: r.code,
            parent_code: r.parent_code || null,
            fields: portableFields(r),
            detail: d
                ? Object.fromEntries(
                      DETAIL_COLUMNS.slice(1).map((k) => [k, d[k] ?? null]),
                  )
                : null,
        };
        if (stable(image) !== stable(item.before))
            throw new Error(`本地数据与增量前置内容不同: ${item.before.code}`);
        ids.set(item.before.code, Number(r.id));
        targets.set(item, Number(r.id));
    }
    const affected = [...ids.values()];
    for (const [i, item] of pack.records.entries()) {
        if (item.before && item.after && item.before.code !== item.after.code)
            await db.execute('UPDATE region SET code=? WHERE id=?', [
                `~pkg-${pack.version}-${i}`,
                targets.get(item),
            ]);
    }
    for (const item of pack.records) {
        if (!item.after) {
            for (const table of ['region_search', 'region_detail', 'region'])
                await db.execute(
                    `DELETE FROM ${table} WHERE ${table === 'region' ? 'id' : 'region_id'}=?`,
                    [targets.get(item)],
                );
            continue;
        }
        const r = item.after;
        let id = targets.get(item);
        if (!id) {
            const [created]: any = await db.execute(
                'INSERT INTO region(code,parent_id,level_type,depth,has_children) VALUES(?,NULL,?,0,0)',
                [r.code, r.fields.level_type],
            );
            id = Number(created.insertId);
            targets.set(item, id);
            affected.push(id);
        }
        ids.set(r.code, id);
    }
    for (const item of pack.records) {
        if (!item.after) continue;
        const r = item.after,
            id = targets.get(item)!;
        let parentId: number | null = null;
        if (r.parent_code) {
            parentId = ids.get(r.parent_code) || null;
            if (!parentId) {
                const [[p]]: any = await db.execute(
                    'SELECT id FROM region WHERE code=?',
                    [r.parent_code],
                );
                parentId = p?.id || null;
            }
            if (!parentId) throw new Error(`增量父级不存在: ${r.parent_code}`);
        }
        await db.execute(
            `UPDATE region SET code=?,parent_id=?,${CORE_FIELDS.map((k) => `\`${k}\`=?`).join(',')} WHERE id=?`,
            [
                r.code,
                parentId,
                ...CORE_FIELDS.map((k) => r.fields[k] ?? null),
                id,
            ],
        );
        if (r.detail) {
            await db.execute(
                `INSERT INTO region_detail(${DETAIL_COLUMNS.join(',')}) VALUES(${DETAIL_COLUMNS.map(() => '?').join(',')}) ON DUPLICATE KEY UPDATE ${DETAIL_COLUMNS.slice(
                    1,
                )
                    .map((k) => `${k}=VALUES(${k})`)
                    .join(',')}`,
                [
                    id,
                    ...DETAIL_COLUMNS.slice(1).map((k) => r.detail![k] ?? null),
                ],
            );
        } else
            await db.execute('DELETE FROM region_detail WHERE region_id=?', [
                id,
            ]);
    }
    if (repair) await repairDerived(db);
    return affected;
}

export async function repairDerived(db: PoolConnection) {
    const [[bad]]: any = await db.query(
        'SELECT COUNT(*) AS n FROM region r LEFT JOIN region p ON p.id=r.parent_id WHERE r.parent_id IS NOT NULL AND p.id IS NULL',
    );
    if (Number(bad.n)) throw new Error('增量会产生孤立节点');
    await db.query(
        `WITH RECURSIVE tree AS (SELECT id,0 AS depth FROM region WHERE parent_id IS NULL UNION ALL SELECT r.id,t.depth+1 FROM region r JOIN tree t ON r.parent_id=t.id) UPDATE region r JOIN tree t ON t.id=r.id SET r.depth=t.depth`,
    );
    const [[tree]]: any = await db.query(
        'WITH RECURSIVE tree AS (SELECT id FROM region WHERE parent_id IS NULL UNION ALL SELECT r.id FROM region r JOIN tree t ON r.parent_id=t.id) SELECT COUNT(*) AS n FROM tree',
    );
    const [[total]]: any = await db.query('SELECT COUNT(*) AS n FROM region');
    if (Number(tree.n) !== Number(total.n)) throw new Error('增量存在循环父级');
    await db.query(
        'UPDATE region r LEFT JOIN (SELECT DISTINCT parent_id FROM region WHERE parent_id IS NOT NULL) p ON p.parent_id=r.id SET r.has_children=(p.parent_id IS NOT NULL)',
    );
    await db.query(
        "INSERT INTO region_search(region_id,parent_id,search_text) SELECT id,parent_id,CONCAT_WS(' ',name_cn,name_en,name_local,name_pinyin,name_jianpin,code) FROM region ON DUPLICATE KEY UPDATE parent_id=VALUES(parent_id),search_text=VALUES(search_text)",
    );
}

const encode = (v: any) =>
    v === null || v === undefined
        ? '\\N'
        : (typeof v === 'object' ? JSON.stringify(v) : String(v))
              .replaceAll('\\', '\\\\')
              .replaceAll('\t', '\\t')
              .replaceAll('\r', '\\r')
              .replaceAll('\n', '\\n');
const decode = (v: string) =>
    v === '\\N'
        ? null
        : v.replace(
              /\\(.)/g,
              (_, c: string) =>
                  ({ t: '\t', r: '\r', n: '\n', '\\': '\\' })[c] ?? c,
          );
const SNAPSHOT_TABLES: Record<string, string[]> = {
    region: REGION_COLUMNS,
    region_detail: DETAIL_COLUMNS,
    region_search: ['region_id', 'parent_id', 'search_text'],
    region_overseas_link: [
        'source',
        'external_id',
        'country_id',
        'region_id',
        'baseline',
        'ignored_hash',
    ],
    region_overseas_conflict: [
        'country_id',
        'source_key',
        'kind',
        'fingerprint',
        'detail',
        'active',
        'action',
        'target_id',
    ],
};
export async function readSnapshotManifest() {
    try {
        const raw = await readFile(
            /* turbopackIgnore: true */ path.join(
                fullDirectory(),
                'manifest.json',
            ),
            'utf8',
        );
        const m = JSON.parse(raw);
        if (
            m.format !== 'region-snapshot-v1' ||
            !Array.isArray(m.files) ||
            !Array.isArray(m.versions)
        )
            throw new Error('全量包清单格式错误');
        return m;
    } catch (e: any) {
        if (e.code === 'ENOENT') return null;
        throw e;
    }
}
async function fileHash(file: string) {
    const h = createHash('sha256');
    for await (const b of createReadStream(/* turbopackIgnore: true */ file))
        h.update(b);
    return h.digest('hex');
}
export async function exportSnapshot(pool: Pool) {
    const db = await pool.getConnection();
    let locked = false;
    try {
        const [[lock]]: any = await db.query(
            "SELECT GET_LOCK('region-data-patch',0) AS acquired",
        );
        if (Number(lock.acquired) !== 1)
            throw new Error('其他数据更新正在执行');
        locked = true;
        await db.beginTransaction();
        const [[pending]]: any = await db.query(
            "SELECT (SELECT COUNT(*) FROM region_change_log WHERE release_version IS NULL)+(SELECT COUNT(*) FROM region_data_release WHERE status='draft')+(SELECT COUNT(*) FROM region_change_review WHERE status='ready') AS n",
        );
        if (Number(pending.n))
            throw new Error('存在未归档修改或草稿，请先发布再导出全量');
        const [[bad]]: any = await db.query(
            "SELECT COUNT(*) AS n FROM (SELECT scope,MAX(version) AS version FROM region_data_release GROUP BY scope) s JOIN region_data_release r ON r.version=s.version WHERE r.status='rolled_back'",
        );
        if (Number(bad.n))
            throw new Error('存在已回退的当前版本，先重放再导出全量');
        await repairDerived(db);
        const [versions]: any = await db.query(
            'SELECT scope,version,checksum FROM data_version ORDER BY scope',
        );
        const id =
                Date.now().toString() +
                '-' +
                checksum(JSON.stringify(versions)).slice(0, 10),
            root = fullDirectory(),
            dir = path.join(root, 'snapshots', id);
        await mkdir(/* turbopackIgnore: true */ dir, { recursive: true });
        const manifest: any = {
            format: 'region-snapshot-v1',
            generated_at: new Date().toISOString(),
            versions,
            files: [],
            tables: {},
        };
        for (const [table, columns] of Object.entries(SNAPSHOT_TABLES)) {
            const [[count]]: any = await db.query(
                `SELECT COUNT(*) AS n FROM ${table}`,
            );
            const total = Number(count.n);
            manifest.tables[table] = total;
            const keys =
                table === 'region_overseas_link'
                    ? ['source', 'external_id']
                    : table === 'region_overseas_conflict'
                      ? ['country_id', 'source_key']
                      : [columns[0]];
            let after: any[] | null = null,
                index = 0;
            while (index * 100000 < total) {
                const name = `${table}-${String(++index).padStart(3, '0')}.tsv.gz`,
                    file = path.join(dir, name);
                let chunkRows = 0;
                async function* rows() {
                    while (chunkRows < 100000) {
                        const [batch]: any = await db.execute(
                            `SELECT ${columns.map((k) => `\`${k}\``).join(',')} FROM ${table} ${after ? `WHERE (${keys.join(',')})>(${keys.map(() => '?').join(',')})` : ''} ORDER BY ${keys.join(',')} LIMIT ${Math.min(10000, 100000 - chunkRows)}`,
                            after || [],
                        );
                        if (!batch.length) break;
                        after = keys.map((k) => batch.at(-1)[k]);
                        chunkRows += batch.length;
                        yield batch
                            .map(
                                (r: any) =>
                                    columns
                                        .map((k) => encode(r[k]))
                                        .join('\t') + '\n',
                            )
                            .join('');
                    }
                }
                await pipeline(
                    Readable.from(rows()),
                    createGzip(),
                    createWriteStream(/* turbopackIgnore: true */ file),
                );
                manifest.files.push({
                    table,
                    columns,
                    rows: chunkRows,
                    path: `snapshots/${id}/${name}`,
                    sha256: await fileHash(file),
                    bytes: (await stat(/* turbopackIgnore: true */ file)).size,
                });
            }
        }
        const [jobs]: any = await db.query(
            'SELECT country_code,calibration,source_versions,status,summary FROM region_overseas_job ORDER BY country_code',
        );
        manifest.overseas = jobs;
        const file = path.join(root, 'manifest.json'),
            temp = file + '.tmp';
        await writeFile(
            /* turbopackIgnore: true */ temp,
            JSON.stringify(manifest, null, 2) + '\n',
        );
        await db.commit();
        await rename(/* turbopackIgnore: true */ temp, file);
        return manifest;
    } catch (e) {
        await db.rollback();
        throw e;
    } finally {
        try {
            if (locked)
                await db.query("SELECT RELEASE_LOCK('region-data-patch')");
        } finally {
            db.release();
        }
    }
}
export async function importSnapshot(db: PoolConnection, manifest: any) {
    const globalBefore = await readVersionState(db);
    for (const table of [
        'region',
        'region_detail',
        'region_search',
        'data_version',
        'region_data_release',
        'region_change_log',
        'region_data_export',
        'region_package_receipt',
        'region_patch',
        'region_overseas_job',
        'region_overseas_link',
        'region_overseas_conflict',
    ]) {
        const [[count]]: any = await db.query(
            `SELECT COUNT(*) AS n FROM ${table}`,
        );
        if (Number(count.n))
            throw new Error('全量导入只接受空库，已有数据请应用增量');
    }
    const root = path.resolve(fullDirectory());
    for (const item of manifest.files) {
        if (
            !SNAPSHOT_TABLES[item.table] ||
            JSON.stringify(item.columns) !==
                JSON.stringify(SNAPSHOT_TABLES[item.table]) ||
            typeof item.path !== 'string'
        )
            throw new Error('全量包字段错误');
        const file = path.resolve(root, item.path);
        if (
            !file.startsWith(root + path.sep) ||
            (await fileHash(file)) !== item.sha256
        )
            throw new Error('全量包路径或校验错误');
        const stream = createReadStream(/* turbopackIgnore: true */ file).pipe(
            createGunzip(),
        );
        const reader = createInterface({ input: stream, crlfDelay: Infinity });
        let batch: any[][] = [],
            count = 0;
        const insert = async () => {
            if (!batch.length) return;
            await db.execute(
                `INSERT INTO ${item.table}(${item.columns.map((k: string) => `\`${k}\``).join(',')}) VALUES ${batch.map(() => `(${item.columns.map(() => '?').join(',')})`).join(',')}`,
                batch.flat(),
            );
            batch = [];
        };
        for await (const line of reader) {
            const values = line.split('\t').map((value, index) => {
                const decoded = decode(value);
                return decoded !== null &&
                    ['lat', 'lng'].includes(item.columns[index])
                    ? Number(decoded)
                    : decoded;
            });
            if (values.length !== item.columns.length)
                throw new Error('全量 TSV 字段数量错误');
            batch.push(values);
            count++;
            if (batch.length >= 1000) await insert();
        }
        await insert();
        if (count !== item.rows) throw new Error('全量包行数校验失败');
    }
    for (const [table, n] of Object.entries(manifest.tables)) {
        if (!SNAPSHOT_TABLES[table]) throw new Error('全量表错误');
        const [[count]]: any = await db.query(
            `SELECT COUNT(*) AS n FROM ${table}`,
        );
        if (Number(count.n) !== n) throw new Error('全量表行数错误');
    }
    const [[bad]]: any = await db.query(
        'SELECT COUNT(*) AS n FROM region r LEFT JOIN region p ON p.id=r.parent_id WHERE r.parent_id IS NOT NULL AND p.id IS NULL',
    );
    if (Number(bad.n)) throw new Error('全量数据存在缺失父级');
    for (const v of manifest.versions) {
        if (![1, 2, 3].includes(v.scope) || !Number.isInteger(v.version))
            throw new Error('全量版本错误');
        await db.execute(
            'INSERT INTO data_version(scope,version,checksum) VALUES(?,?,?)',
            [v.scope, v.version, v.checksum || null],
        );
    }
    for (const j of manifest.overseas || [])
        await db.execute(
            `INSERT IGNORE INTO region_overseas_job(country_id,country_code,calibration,source_versions,status,summary,next_run_at) SELECT id,?,?,?,?,?,UTC_TIMESTAMP()+INTERVAL ? HOUR FROM region WHERE level_type=210 AND name_local=?`,
            [
                j.country_code,
                JSON.stringify(parse(j.calibration)),
                JSON.stringify(parse(j.source_versions)),
                ['completed', 'conflicts'].includes(j.status)
                    ? j.status
                    : 'pending',
                JSON.stringify(parse(j.summary) || null),
                j.status === 'completed'
                    ? 24
                    : j.status === 'conflicts'
                      ? 1
                      : 0,
                j.country_code,
            ],
        );
    await recordGlobalVersion(db, globalBefore);
}
