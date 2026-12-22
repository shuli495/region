import type { PoolConnection } from 'mysql2/promise';
import type { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import {
    createTable,
    decode,
    Progress,
    Row,
    validateTree,
} from './EditionFiles';
import { DETAIL_COLUMNS, REGION_COLUMNS } from './DataFiles';
import { nextOverseasSync, readSchedule } from './SyncSchedule';
import type { Mapping } from './EditionMerge';

export const editionSchema = [
    'CREATE TABLE IF NOT EXISTS region_edition_state (id TINYINT PRIMARY KEY, version VARCHAR(16) NOT NULL, digest CHAR(64) NOT NULL, mapping JSON NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB',
    'CREATE TABLE IF NOT EXISTS region_edition_job (id TINYINT PRIMARY KEY, token CHAR(36), status VARCHAR(20), step VARCHAR(180), progress TINYINT, plan JSON, last_error TEXT, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4',
    'CREATE TABLE IF NOT EXISTS region_edition_conflict (id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, token CHAR(36) NOT NULL, item JSON NOT NULL, risk TINYINT NOT NULL, decision JSON, KEY by_job(token,id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4',
    'CREATE TABLE IF NOT EXISTS region_edition_history (id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, previous_version VARCHAR(16), version VARCHAR(16) NOT NULL, before_hash CHAR(64), after_hash CHAR(64), before_state JSON, after_state JSON, totals JSON, status VARCHAR(16), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB',
    'CREATE TABLE IF NOT EXISTS region_edition_chunk (history_id INT UNSIGNED, kind VARCHAR(12), part INT UNSIGNED, payload LONGBLOB NOT NULL, PRIMARY KEY(history_id,kind,part)) ENGINE=InnoDB',
];
export async function bulk(c: PoolConnection, sql: string, values: any[][]) {
    for (let i = 0; i < values.length; i += 500)
        await c.query(sql, [values.slice(i, i + 500)]);
}
export async function state(c: PoolConnection) {
    const [[row]]: any = await c.query(
        'SELECT version,digest,mapping FROM region_edition_state WHERE id=1',
    );
    return row as Row | undefined;
}
export async function setState(c: PoolConnection, row: Row) {
    await c.execute(
        'INSERT INTO region_edition_state(id,version,digest,mapping) VALUES(1,?,?,?) ON DUPLICATE KEY UPDATE version=VALUES(version),digest=VALUES(digest),mapping=VALUES(mapping)',
        [row.version, row.digest, JSON.stringify(row.mapping)],
    );
}
// Locally persist the remote baseline, independently of user edits or Git pruning.
export async function saveRows(
    c: PoolConnection,
    db: DatabaseSync,
    table: string,
    history: number,
    kind: string,
) {
    let buf = '',
        part = 0;
    async function flush() {
        if (!buf) return;
        await c.execute('INSERT INTO region_edition_chunk VALUES(?,?,?,?)', [
            history,
            kind,
            part++,
            gzipSync(buf, { level: 1 }),
        ]);
        buf = '';
    }
    for (const r of db
        .prepare('SELECT * FROM ' + table + ' ORDER BY id')
        .iterate()) {
        buf += r.id + ':' + r.data + '\n';
        if (buf.length > 2000000) await flush();
    }
    await flush();
}
export async function restoreRows(
    c: PoolConnection,
    db: DatabaseSync,
    table: string,
    history: number,
    kind: string,
) {
    createTable(db, table);
    const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?,?)');
    db.exec('BEGIN');
    for (let i = 0; ; i++) {
        const [[r]]: any = await c.execute(
            'SELECT payload FROM region_edition_chunk WHERE history_id=? AND kind=? AND part=?',
            [history, kind, i],
        );
        if (!r) break;
        for (const line of gunzipSync(r.payload)
            .toString()
            .trimEnd()
            .split('\n')) {
            const split = line.indexOf(':');
            insert.run(Number(line.slice(0, split)), line.slice(split + 1));
        }
    }
    db.exec('COMMIT');
}
export async function applyRows(
    c: PoolConnection,
    db: DatabaseSync,
    progress: Progress,
    divergent = false,
) {
    validateTree(db, 'result');
    const parent = new Map<number, number>(),
        hasChildren = new Set<number>(),
        countries = new Map<number, string>();
    for (const r of db
        .prepare(
            "SELECT id,json_extract(data,'$[0]') parent,json_extract(data,'$[2]') grade, json_extract(data,'$[5]') iso FROM result",
        )
        .iterate()) {
        const id = Number(r.id),
            p = Number(r.parent);
        parent.set(id, p);
        if (p) hasChildren.add(p);
        if (
            Number(r.grade) === 210 &&
            /^[A-Z]{2}$/.test(String(r.iso)) &&
            !['CN', 'HK', 'MO', 'TW'].includes(String(r.iso))
        )
            countries.set(id, String(r.iso));
    }
    const size = parent.size;
    await progress('校验行政关系', 63);
    // Release codes can be exchanged. Remove all changed identities before reinserting them.
    await c.query('DROP TEMPORARY TABLE IF EXISTS edition_ids');
    await c.query(
        'CREATE TEMPORARY TABLE edition_ids(id INT UNSIGNED PRIMARY KEY) ENGINE=InnoDB',
    );
    const ids: number[][] = [];
    const changed = new Set<number>();
    for (const r of db
        .prepare(
            'SELECT l.id FROM local l LEFT JOIN result t ON t.id=l.id WHERE t.data IS NOT l.data UNION ALL SELECT t.id FROM result t LEFT JOIN local l ON l.id=t.id WHERE l.id IS NULL',
        )
        .iterate()) {
        changed.add(Number(r.id));
        ids.push([Number(r.id)]);
    }
    await bulk(c, 'INSERT INTO edition_ids VALUES ?', ids);
    // A custom logo follows the local identity on a code change.
    const [logos]: any = await c.query(
        'SELECT l.code,l.logo,r.id FROM region_logo l JOIN region r ON l.code=r.code JOIN edition_ids i ON i.id=r.id',
    );
    const get = db.prepare('SELECT data FROM result WHERE id=?');
    const moved = logos
        .map((r: Row) => {
            const next = get.get(r.id);
            return {
                ...r,
                next: next ? decode(String(next.data)).code : r.code,
            };
        })
        .filter((r: Row) => r.next !== r.code);
    if (moved.length) {
        await c.query('DELETE FROM region_logo WHERE code IN (?)', [
            moved.map((r: Row) => r.code),
        ]);
        await bulk(
            c,
            'INSERT INTO region_logo(code,logo) VALUES ?',
            moved.map((r: Row) => [r.next, r.logo]),
        );
    }
    for (const [table, key] of [
        ['region_search', 'region_id'],
        ['region_detail', 'region_id'],
        ['region', 'id'],
    ])
        await c.query(
            'DELETE t FROM ' + table + ' t JOIN edition_ids i ON i.id=t.' + key,
        );
    let nodes: any[][] = [],
        details: any[][] = [],
        links: any[][] = [],
        count = 0;
    // Some historical snapshots have duplicate external IDs. Never assign these to a random node.
    const duplicateGeo = new Set(
        db
            .prepare(
                "SELECT json_extract(data,'$[17]') gn FROM result WHERE json_extract(data,'$[17]') IS NOT NULL GROUP BY 1 HAVING count(*)>1",
            )
            .all()
            .map((r) => Number(r.gn)),
    );
    async function flush() {
        await bulk(
            c,
            'INSERT INTO region(' + REGION_COLUMNS.join(',') + ') VALUES ?',
            nodes,
        );
        await bulk(
            c,
            'INSERT INTO region_detail(' +
                DETAIL_COLUMNS.join(',') +
                ') VALUES ?',
            details,
        );
        await bulk(
            c,
            'INSERT INTO region_overseas_link(source,external_id,country_id,region_id,baseline) VALUES ?',
            links,
        );
        nodes = [];
        details = [];
        links = [];
    }
    // Keep the upstream baseline distinct from local overrides for future syncs.
    const upstream = divergent
        ? db.prepare('SELECT data FROM remote WHERE id=?')
        : null;
    await c.query('DELETE FROM region_overseas_link');
    for (const row of db
        .prepare('SELECT id,data FROM result ORDER BY id')
        .iterate()) {
        const id = Number(row.id),
            r = decode(String(row.data));
        let depth = 0,
            key = id,
            country = 0;
        while (key) {
            if (countries.has(key)) country = key;
            key = parent.get(key)!;
            if (key) depth++;
        }
        if (r.geo_names_id && country && !duplicateGeo.has(r.geo_names_id)) {
            const snapshot = upstream?.get(id);
            const remote = snapshot ? decode(String(snapshot.data)) : null;
            const baseline =
                remote?.geo_names_id === r.geo_names_id ? remote : r;
            if (country !== id)
                links.push([
                    'geonames',
                    String(r.geo_names_id),
                    country,
                    id,
                    JSON.stringify({
                        parent_id: baseline.parent_id,
                        level_type: baseline.level_type,
                        name_cn: baseline.name_cn,
                        name_en: baseline.name_en,
                        name_local: baseline.name_local,
                        lat: baseline.lat,
                        lng: baseline.lng,
                    }),
                ]);
        }
        if (changed.has(id)) {
            const core: Row = {
                ...r,
                id,
                depth,
                has_children: Number(hasChildren.has(id)),
            };
            nodes.push(REGION_COLUMNS.map((k) => core[k]));
            if (r.detail)
                details.push([id, ...DETAIL_COLUMNS.slice(1).map((k) => r[k])]);
        }
        if (++count % 2000 === 0) await flush();
        if (count % 50000 === 0)
            await progress(
                '写入区划和来源关联',
                65 + Math.floor((count * 26) / size),
            );
    }
    await flush();
    await progress('重建搜索索引', 92);
    await c.query(
        'UPDATE region r LEFT JOIN (SELECT DISTINCT parent_id FROM region WHERE parent_id IS NOT NULL) p ON r.id=p.parent_id SET r.has_children=(p.parent_id IS NOT NULL) WHERE r.has_children<>(p.parent_id IS NOT NULL)',
    );
    await c.query(
        'WITH RECURSIVE tree AS (SELECT id,0 d FROM region WHERE parent_id IS NULL UNION ALL SELECT r.id,t.d+1 FROM region r JOIN tree t ON r.parent_id=t.id) UPDATE region r JOIN tree t ON t.id=r.id SET r.depth=t.d WHERE r.depth<>t.d',
    );
    await c.query(
        "INSERT INTO region_search(region_id,parent_id,search_text) SELECT r.id,r.parent_id,CONCAT_WS(' ',r.name_cn,r.name_en,r.name_local,r.name_pinyin,r.name_jianpin,r.code) FROM region r JOIN edition_ids i ON i.id=r.id",
    );

    const [[check]]: any = await c.query(
        'SELECT COUNT(*) n,SUM(s.region_id IS NULL OR NOT(s.parent_id<=>r.parent_id) OR (r.parent_id IS NOT NULL AND (p.id IS NULL OR r.depth<>p.depth+1))) bad FROM region r LEFT JOIN region p ON p.id=r.parent_id LEFT JOIN region_search s ON s.region_id=r.id',
    );
    if (Number(check.n) !== size || Number(check.bad))
        throw Error('区划结构或搜索索引校验失败');
    return countries;
}
export async function applyAux(
    c: PoolConnection,
    countries: Map<number, string>,
    aux: Row,
    mapping: Mapping,
    restore = false,
) {
    const ids = new Map([...countries].map(([id, cc]) => [cc, id]));
    const map = new Map(mapping);
    const next = nextOverseasSync(await readSchedule(c));
    await c.query(
        'DELETE j FROM region_overseas_job j LEFT JOIN region r ON j.country_id=r.id WHERE r.id IS NULL',
    );
    if (restore)
        for (const table of [
            'region_overseas_keep',
            'region_overseas_parent_map',
            'region_overseas_exception',
        ])
            await c.query('DELETE FROM ' + table);
    await bulk(
        c,
        'INSERT INTO region_overseas_job(country_id,country_code,status,summary,next_run_at) VALUES ? ON DUPLICATE KEY UPDATE status=VALUES(status),snapshot_dir=NULL,summary=VALUES(summary),calibration=NULL,last_error=NULL,release_version=NULL,next_run_at=VALUES(next_run_at)',
        [...countries].map(([id, code]) => [
            id,
            code,
            'completed',
            JSON.stringify({
                authority: 'geonames',
                sources: {
                    geonames:
                        aux.sources?.find((r: Row) => r.country_code === code)
                            ?.geodate || null,
                },
                changes: 0,
                conflicts: 0,
            }),
            Number.isFinite(next.getTime())
                ? next
                : new Date('9999-12-31T00:00:00Z'),
        ]),
    );
    await bulk(
        c,
        'INSERT IGNORE INTO region_overseas_keep(country_id,source_key,fingerprint) VALUES ?',
        aux.keep
            .filter((r: Row) => ids.has(r.country_code))
            .map((r: Row) => [
                ids.get(r.country_code),
                r.source_key,
                r.fingerprint,
            ]),
    );
    await bulk(
        c,
        'INSERT IGNORE INTO region_overseas_parent_map(country_id,source_key,target_id) VALUES ?',
        aux.parents
            .filter((r: Row) => ids.has(r.country_code))
            .map((r: Row) => [
                ids.get(r.country_code),
                r.source_key,
                map.get(r.target_id) ?? r.target_id,
            ]),
    );
    await bulk(
        c,
        'INSERT INTO region_overseas_exception(geo_names_id,country_code,source_data) VALUES ? ON DUPLICATE KEY UPDATE source_data=VALUES(source_data),country_code=VALUES(country_code)',
        aux.exceptions.map((r: Row) => [
            r.geo_names_id,
            r.country_code,
            JSON.stringify(r.source_data),
        ]),
    );
}
