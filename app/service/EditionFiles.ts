import { createHash, randomUUID } from 'node:crypto';
import { createGzip, createGunzip, gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import type { PoolConnection } from 'mysql2/promise';
import { DETAIL_COLUMNS } from './DataFiles';
const fs = process.getBuiltinModule('fs');
const path = process.getBuiltinModule('path');
const os = process.getBuiltinModule('os');
export const directory = () =>
    process.env.REGION_RELEASE_DIRECTORY || path.join(process.cwd(), 'data');
export const fields = [
    'parent_id',
    'code',
    'level_type',
    'name_cn',
    'name_en',
    'name_local',
    'name_pinyin',
    'name_jianpin',
    'detail',
    ...DETAIL_COLUMNS.slice(1),
];
export type Row = Record<string, any>;
type Asset = { file: string; bytes: number; sha256: string };
type Part = Asset & { rows: number };
type Snapshot = { parts: Part[]; bytes: number };
export type Edition = {
    full?: Snapshot;
    version: string;
    previous: string | null;
    kind: 'base' | 'update';
    file?: string;
    sha256: string;
    digest: string;
    count: number;
    bytes: number;
    added: number;
    changed: number;
    removed: number;
    created: string;
    versions: number[];
};
export type Index = { format: 1; releases: Edition[] };
export const today = () =>
    'v' +
    new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    })
        .format(new Date())
        .replaceAll('-', '');
export function validDate(v: string) {
    if (!/^v20\d{6}$/.test(v)) return false;
    const iso = v.slice(1, 5) + '-' + v.slice(5, 7) + '-' + v.slice(7);
    const date = new Date(iso);
    return (
        Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso)
    );
}
export async function manifest(): Promise<Index> {
    const file = path.join(directory(), 'full', 'release.json');
    let raw: string;
    try {
        raw = await fs.promises.readFile(
            /* turbopackIgnore: true */ file,
            'utf8',
        );
    } catch (e: any) {
        if (e.code === 'ENOENT') return { format: 1, releases: [] };
        throw e;
    }
    return parseManifest(raw);
}
export function parseManifest(raw: string): Index {
    const data = JSON.parse(raw);
    if (
        data.format !== 1 ||
        !Array.isArray(data.releases) ||
        !data.releases.length
    )
        throw Error('发行清单格式错误');
    let previous: string | null = null;
    let priorCount = 0;
    for (const r of data.releases) {
        if (
            typeof r.version !== 'string' ||
            !validDate(r.version) ||
            r.previous !== previous ||
            (previous && previous >= r.version) ||
            !['base', 'update'].includes(r.kind) ||
            (!previous && r.kind !== 'base') ||
            r.file !==
                (r.kind === 'update' ? r.version + '.jsonl.gz' : undefined) ||
            ![r.digest, r.sha256].every((v) => /^[0-9a-f]{64}$/.test(v)) ||
            ![r.bytes, r.added, r.changed, r.removed].every(
                (x) => Number.isSafeInteger(x) && x >= 0,
            ) ||
            r.bytes === 0 ||
            priorCount + r.added - r.removed !== r.count ||
            !Number.isSafeInteger(r.count) ||
            r.count <= 0 ||
            !Array.isArray(r.versions) ||
            r.versions.length !== 3 ||
            r.versions.some(
                (v: any) => !Number.isSafeInteger(v) || v < 0 || v > 4294967295,
            )
        )
            throw Error('发行版本链或文件名异常');
        priorCount = r.count;
        previous = r.version;
    }
    const latest = data.releases.at(-1);
    validateParts(latest.full, latest.count);
    return data;
}
export async function workspace<T>(work: (db: DatabaseSync) => Promise<T>) {
    const tmp = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'region-edition-'),
    );
    try {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(path.join(tmp, 'work.db'));
        try {
            db.exec(
                'PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-65536; PRAGMA temp_store=FILE',
            );
            return await work(db);
        } finally {
            db.close();
        }
    } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true });
    }
}
export function createTable(db: DatabaseSync, table: string) {
    db.exec(
        'CREATE TABLE ' +
            table +
            '(id INTEGER PRIMARY KEY, data TEXT NOT NULL)',
    );
}
export function encode(r: Row) {
    return JSON.stringify(fields.map((k) => r[k] ?? null));
}
export function decode(data: string): Row {
    const values = JSON.parse(data);
    return Object.fromEntries(fields.map((key, i) => [key, values[i]]));
}
export type Progress = (step: string, percent: number) => Promise<void>;
export async function readLocal(
    c: PoolConnection,
    db: DatabaseSync,
    progress: Progress,
) {
    createTable(db, 'local');
    const insert = db.prepare('INSERT INTO local VALUES(?,?)');
    const [[{ n }]]: any = await c.query('select count(*) n from region');
    let last = 0,
        count = 0;
    db.exec('BEGIN');
    for (;;) {
        const [rows]: any = await c.query(
            'SELECT r.*,d.*,d.region_id IS NOT NULL AS detail FROM region r LEFT JOIN region_detail d ON d.region_id=r.id WHERE r.id>? ORDER BY r.id LIMIT 10000',
            [last],
        );
        if (!rows.length) break;
        for (const r of rows) {
            r.detail = Number(r.detail);
            insert.run(r.id, encode(r));
            last = r.id;
        }
        count += rows.length;
        if (count % 100000 === 0)
            await progress('读取本地数据', Math.floor((count * 20) / n));
    }
    db.exec('COMMIT');
    return count;
}
export function content(db: DatabaseSync, table: string) {
    const h = createHash('sha256');
    let count = 0;
    for (const row of db
        .prepare('SELECT id,data FROM ' + table + ' ORDER BY id')
        .iterate()) {
        h.update(row.id + ':' + row.data + '\n');
        count++;
    }
    return { digest: h.digest('hex'), count };
}
export function validateTree(db: DatabaseSync, table: string) {
    const issue = db
        .prepare(
            'SELECT id FROM ' +
                table +
                ' WHERE json_array_length(data)<>' +
                fields.length +
                " OR id<1 OR id>4294967295 OR json_type(data,'$[1]')<>'text' OR length(json_extract(data,'$[1]')) NOT BETWEEN 1 AND 32 OR json_extract(data,'$[2]') NOT BETWEEN 100 AND 899 OR json_type(data,'$[0]') NOT IN ('integer','null') LIMIT 1",
        )
        .get();
    if (issue) throw Error('发行节点字段异常 ' + issue.id);
    // The legacy base already shipped the CN root coordinates in reverse order.
    // Permit that exact baseline, while rejecting new out-of-range values.
    const invalid = db
        .prepare(
            'SELECT id FROM ' +
                table +
                " WHERE json_extract(data,'$[0]')<=0 OR json_extract(data,'$[1]') GLOB '*[^a-zA-Z0-9:/_-]*' OR json_type(data,'$[2]')!='integer' OR json_extract(data,'$[8]') NOT IN (0,1) OR ((abs(json_extract(data,'$[13]'))>180 OR abs(json_extract(data,'$[14]'))>90) AND NOT (json_extract(data,'$[1]')='296' AND json_extract(data,'$[5]')='CN' AND json_extract(data,'$[13]')=39.55 AND json_extract(data,'$[14]')=116.2)) LIMIT 1",
        )
        .get();
    if (invalid) throw Error('地区代码、父级或坐标无效 ' + invalid.id);
    db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS ' +
            table +
            '_code ON ' +
            table +
            "(json_extract(data,'$[1]'))",
    );
    const parents = new Map<number, number>();
    for (const row of db
        .prepare("SELECT id,json_extract(data,'$[0]') p FROM " + table)
        .iterate())
        parents.set(Number(row.id), Number(row.p));
    for (const id of parents.keys()) {
        let key = id;
        let depth = 0;
        while (key) {
            if (!parents.has(key) || ++depth > 64)
                throw Error('父级缺失或存在循环 ' + id);
            key = parents.get(key)!;
        }
    }
}
export async function auxiliary(c: PoolConnection) {
    const fetch = async (sql: string) => (await c.query(sql))[0];
    return {
        exceptions: await fetch(
            'SELECT geo_names_id,country_code,source_data FROM region_overseas_exception ORDER BY geo_names_id',
        ),
        keep: await fetch(
            'SELECT j.country_code,k.source_key,k.fingerprint FROM region_overseas_keep k JOIN region_overseas_job j USING(country_id) ORDER BY j.country_code,k.source_key',
        ),
        parents: await fetch(
            'SELECT j.country_code,m.source_key,m.target_id FROM region_overseas_parent_map m JOIN region_overseas_job j USING(country_id) ORDER BY j.country_code,m.source_key',
        ),
        sources: await fetch(
            "SELECT country_code,summary->>'$.sources.geonames' AS geodate FROM region_overseas_job ORDER BY country_code",
        ),
    };
}
export async function fileHash(file: string) {
    const h = createHash('sha256');
    for await (const b of fs.createReadStream(/* turbopackIgnore: true */ file))
        h.update(b);
    return h.digest('hex');
}
const partPattern =
    /^(version|continent|country|(?:cn|ot)_(?:province|city|area|street|village))-(\d{3,})-([0-9a-f]{12})\.jsonl\.gz$/;
const maxBytes = 8 * 1024 * 1024;
function validateParts(full: Snapshot, count: number) {
    if (!full || !Array.isArray(full.parts) || !full.parts.length)
        throw Error('缺少全量分片');
    let total = 0,
        bytes = 0;
    const names = new Set<string>();
    for (const [i, part] of full.parts.entries()) {
        const match = partPattern.exec(part.file);
        if (
            typeof part.file !== 'string' ||
            !match ||
            (i === 0) !== (match[1] === 'version') ||
            names.has(part.file) ||
            !Number.isSafeInteger(part.rows) ||
            part.rows < 0 ||
            !Number.isSafeInteger(part.bytes) ||
            part.bytes <= 0 ||
            part.bytes > maxBytes ||
            !/^[0-9a-f]{64}$/.test(part.sha256) ||
            !part.sha256.startsWith(match[3])
        )
            throw Error('全量分片信息无效');
        names.add(part.file);
        total += part.rows;
        bytes += part.bytes;
    }
    if (total !== count || bytes !== full.bytes)
        throw Error('全量分片统计不一致');
}
function section(grade: number, china: boolean) {
    if (grade < 200) return 'continent';
    if (grade < 300) return 'country';
    const level =
        grade < 500
            ? 'province'
            : grade < 600
              ? 'city'
              : grade < 700
                ? 'area'
                : grade < 800
                  ? 'street'
                  : 'village';
    return (china ? 'cn_' : 'ot_') + level;
}

// The version header is separate so an unchanged group is byte-identical across releases.
export async function writeSnapshot(
    db: DatabaseSync,
    header: Row,
    root: string,
    progress: Progress,
) {
    const parts: Part[] = [];
    const counters = new Map<string, number>();
    async function write(group: string, lines: string[]) {
        const bytes = gzipSync(lines.join(''), { level: 6 });
        if (bytes.length > maxBytes) {
            if (lines.length === 1) throw Error('单条数据超过分片大小限制');
            const mid = Math.floor(lines.length / 2);
            await write(group, lines.slice(0, mid));
            await write(group, lines.slice(mid));
            return;
        }
        const number = (counters.get(group) || 0) + 1;
        counters.set(group, number);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const file =
            [group, String(number).padStart(3, '0'), sha256.slice(0, 12)].join(
                '-',
            ) + '.jsonl.gz';
        const dest = path.join(root, file);
        const temp = dest + '.' + randomUUID() + '.tmp';
        try {
            await fs.promises.writeFile(temp, bytes, { flag: 'wx' });
            await fs.promises.link(temp, dest).catch(async (e: any) => {
                if (e.code !== 'EEXIST' || (await fileHash(dest)) !== sha256)
                    throw e;
            });
        } finally {
            await fs.promises.rm(temp, { force: true });
        }
        parts.push({
            file,
            sha256,
            bytes: bytes.length,
            rows: group === 'version' ? 0 : lines.length,
        });
    }
    await write('version', [
        JSON.stringify({ ...header, kind: 'base', previous: null }) + '\n',
    ]);
    const parents = new Map<number, number>();
    const domestic = new Set<number>();
    for (const row of db
        .prepare(
            "SELECT id,json_extract(data,'$[0]') parent,json_extract(data,'$[5]') iso,json_extract(data,'$[2]') grade FROM local",
        )
        .iterate()) {
        parents.set(Number(row.id), Number(row.parent));
        if (row.grade === 210 && row.iso === 'CN') domestic.add(Number(row.id));
    }
    const chunks = new Map<string, string[]>();
    let processed = 0;
    for (const row of db
        .prepare(
            "SELECT id,data,json_extract(data,'$[2]') grade FROM local ORDER BY id",
        )
        .iterate()) {
        let ancestor = Number(row.id);
        while (ancestor && !domestic.has(ancestor))
            ancestor = parents.get(ancestor) || 0;
        const group = section(Number(row.grade), domestic.has(ancestor));
        if (!chunks.has(group)) chunks.set(group, []);
        const chunk = chunks.get(group)!;
        chunk.push(row.id + ':' + row.data + '\n');
        if (chunk.length === 100000) {
            await write(group, chunk);
            chunks.delete(group);
        }
        if (++processed % 100000 === 0)
            await progress(
                '写入全量分片',
                60 + Math.floor((15 * processed) / parents.size),
            );
    }
    for (const [group, chunk] of chunks) await write(group, chunk);
    return { parts, bytes: parts.reduce((n, p) => n + p.bytes, 0) };
}
async function readAsset(
    file: string,
    asset: Asset,
    consume: (line: string) => void,
) {
    if (
        (await fs.promises.stat(file)).size !== asset.bytes ||
        (await fileHash(file)) !== asset.sha256
    )
        throw Error('文件校验失败 ' + asset.file);
    const input = fs.createReadStream(/* turbopackIgnore: true */ file);
    const unzip = createGunzip();
    const transfer = pipeline(input, unzip);
    void transfer.catch(() => {});
    try {
        for await (const line of createInterface({
            input: unzip,
            crlfDelay: Infinity,
        }))
            consume(line);
        await transfer;
    } finally {
        input.destroy();
        unzip.destroy();
    }
}
export async function loadEdition(
    db: DatabaseSync,
    table: string,
    chain: Edition[],
    progress: Progress,
    from?: string,
) {
    createTable(db, table);
    const latest = chain.at(-1);
    if (!latest) throw Error('缺少基础包');
    const pos = chain.findIndex((r) => r.version === from);
    const updates = chain.slice(pos + 1);
    const increment =
        pos >= 0 &&
        updates.length > 0 &&
        updates.every(
            (r) =>
                r.kind === 'update' &&
                fs.existsSync(path.join(directory(), 'patches', r.file!)),
        );
    if (increment) db.exec('INSERT INTO ' + table + ' SELECT * FROM base');
    const set = db.prepare(
        (increment ? 'INSERT OR REPLACE' : 'INSERT') +
            ' INTO ' +
            table +
            ' VALUES(?,?)',
    );
    const remove = db.prepare('DELETE FROM ' + table + ' WHERE id=?');
    let meta: Row = {};
    for (const r of increment ? updates : [latest]) {
        await progress('校验并读取 ' + r.version, 25);
        if (!increment) validateParts(r.full!, r.count);
        const assets: Part[] = increment
            ? [
                  {
                      file: r.file!,
                      sha256: r.sha256,
                      bytes: r.bytes,
                      rows: r.added + r.changed + r.removed,
                  },
              ]
            : r.full!.parts;
        db.exec('BEGIN');
        let header = true;
        for (const asset of assets) {
            let last = 0,
                count = 0;
            await readAsset(
                path.join(
                    directory(),
                    increment ? 'patches' : 'full',
                    asset.file,
                ),
                asset,
                (line) => {
                    if (header) {
                        meta = JSON.parse(line);
                        if (
                            meta.version !== r.version ||
                            meta.previous !== (increment ? r.previous : null) ||
                            meta.format !== 1 ||
                            meta.kind !== (increment ? 'update' : 'base') ||
                            JSON.stringify(meta.fields) !==
                                JSON.stringify(fields) ||
                            JSON.stringify(meta.versions) !==
                                JSON.stringify(r.versions)
                        )
                            throw Error('数据包头不匹配');
                        header = false;
                        return;
                    }
                    const split = line.indexOf(':');
                    const id = Number(line.slice(0, split));
                    const value = line.slice(split + 1);
                    if (
                        split <= 0 ||
                        !Number.isSafeInteger(id) ||
                        id <= last ||
                        id > 4294967295
                    )
                        throw Error('数据包节点标识重复或无效');
                    last = id;
                    count++;
                    if (value === 'null') {
                        if (!increment || !remove.run(id).changes)
                            throw Error('待撤销节点不存在');
                    } else set.run(id, value);
                },
            );
            if (count !== asset.rows)
                throw Error('数据包行数错误 ' + asset.file);
        }
        db.exec('COMMIT');
        const state = content(db, table);
        if (header || state.count !== r.count || state.digest !== r.digest)
            throw Error('数据内容校验失败 ' + r.version);
    }
    validateTree(db, table);
    return meta;
}
export function remapRows(
    db: DatabaseSync,
    table: string,
    mapping: Map<number, number>,
) {
    db.exec('CREATE TEMP TABLE moved(id INTEGER PRIMARY KEY,data TEXT)');
    const move = db.prepare('INSERT INTO moved VALUES(?,?)');
    const remove = db.prepare('DELETE FROM ' + table + ' WHERE id=?');
    const get = db.prepare('SELECT data FROM ' + table + ' WHERE id=?');
    for (const [id, target] of mapping) {
        const row = get.get(id);
        if (row) {
            move.run(target, row.data);
            remove.run(id);
        }
    }
    db.exec('INSERT INTO ' + table + ' SELECT * FROM moved;DROP TABLE moved');
    const edit = db.prepare('UPDATE ' + table + ' SET data=? WHERE id=?');
    for (const row of db.prepare('SELECT id,data FROM ' + table).iterate()) {
        const v = JSON.parse(String(row.data));
        if (mapping.has(v[0])) {
            v[0] = mapping.get(v[0]);
            edit.run(JSON.stringify(v), row.id);
        }
    }
}
// A receiver may publish its own next release. Preserve the original keys of
// remapped records and allocate a fresh key for each colliding local addition.
export function publicationKeys(db: DatabaseSync, pairs: [number, number][]) {
    const reverse = new Map(
        pairs.map(([external, local]) => [local, external]),
    );
    if (!pairs.length) return reverse;
    const max = Number(db.prepare('SELECT max(id) n FROM local').get()!.n);
    let next = max + 1;
    for (const [key] of pairs) next = Math.max(next, key + 1);
    const present = db.prepare('SELECT id FROM local WHERE id=?');
    for (const [key] of [...pairs]) {
        if (!reverse.has(key) && present.get(key)) {
            reverse.set(key, next);
            pairs.push([next++, key]);
        }
    }
    remapRows(db, 'local', reverse);
    return reverse;
}
export async function generate(
    c: PoolConnection,
    kind: 'base' | 'update',
    version: string,
    progress: Progress,
    expected?: string,
    mapping: [number, number][] = [],
) {
    const root = path.join(directory(), 'full');

    await fs.promises.mkdir(root, { recursive: true });
    const index = await manifest();
    const prev = index.releases.at(-1);
    const previous = prev?.version || null;
    if (prev) {
        kind = 'update';
        await fs.promises.mkdir(path.join(directory(), 'patches'), {
            recursive: true,
        });
    }
    if (expected !== undefined && expected !== (previous || ''))
        throw Error('发行清单已变化，请刷新');
    if (!validDate(version) || (previous && version <= previous))
        throw Error('请使用晚于上次发行的日期，同一天只能发行一次');
    if (!previous && kind === 'update') throw Error('请先生成基础包');
    const [versions]: any = await c.query(
        'SELECT scope,version FROM data_version',
    );
    const scopeVersions = [1, 2, 3].map((scope) =>
        Number(versions.find((r: any) => r.scope === scope)?.version || 0),
    );
    return workspace(async (db) => {
        const n = await readLocal(c, db, progress);
        if (!n) throw Error('空库不能发行');
        const reverse = publicationKeys(db, mapping);
        await progress('检查区划层级', 21);
        validateTree(db, 'local');
        const state = content(db, 'local');
        const old = prev
            ? await loadEdition(db, 'base', index.releases, progress)
            : null;
        const aux = await auxiliary(c);
        for (const parent of aux.parents as Row[])
            parent.target_id =
                reverse.get(parent.target_id) ?? parent.target_id;
        const header = {
            format: 1,
            kind,
            previous,
            version,
            fields,
            versions: scopeVersions,
            aux,
        };
        const file = version + '.jsonl.gz';
        const target = path.join(directory(), 'patches', file);
        const temp = target + '.' + randomUUID() + '.tmp';
        const stats = { added: 0, changed: 0, removed: 0 };
        const query = prev
            ? 'SELECT l.id,l.data,b.data prior FROM local l LEFT JOIN base b ON b.id=l.id UNION ALL SELECT b.id,NULL,b.data FROM base b LEFT JOIN local l ON l.id=b.id WHERE l.id IS NULL ORDER BY 1'
            : 'SELECT id,data,NULL prior FROM local ORDER BY id';
        async function* lines() {
            yield JSON.stringify(header) + '\n';
            let chunk = '';
            let processed = 0;
            for (const row of db.prepare(query).iterate()) {
                if (row.prior !== row.data) {
                    if (row.data === null) stats.removed++;
                    else if (row.prior === null) stats.added++;
                    else stats.changed++;
                }
                if (row.prior !== row.data)
                    chunk += row.id + ':' + row.data + '\n';
                if (chunk.length > 256000) {
                    yield chunk;
                    chunk = '';
                }
                if (++processed % 100000 === 0)
                    await progress(
                        '写入发行文件',
                        Math.min(75, 35 + Math.floor((processed * 24) / n)),
                    );
            }
            if (chunk) yield chunk;
        }
        const tempIndex = path.join(root, '.release-' + randomUUID() + '.tmp');
        try {
            if (prev) {
                await pipeline(
                    Readable.from(lines()),
                    createGzip({ level: 6 }),
                    fs.createWriteStream(/* turbopackIgnore: true */ temp, {
                        flags: 'wx',
                    }),
                );
                if (
                    !stats.added &&
                    !stats.changed &&
                    !stats.removed &&
                    JSON.stringify(old?.aux) === JSON.stringify(aux)
                )
                    throw Error('没有待发行的变更');
            } else stats.added = n;
            const full = await writeSnapshot(db, header, root, progress);
            validateParts(full, n);
            const bytes = prev
                ? (await fs.promises.stat(temp)).size
                : full.bytes;
            const sha256 = prev
                ? await fileHash(temp)
                : createHash('sha256')
                      .update(JSON.stringify(full.parts))
                      .digest('hex');
            const r: Edition = {
                kind,
                version,
                previous,
                file: prev ? file : undefined,
                bytes,
                sha256,
                full,
                created: new Date().toISOString(),
                versions: scopeVersions,
                ...state,
                ...stats,
            };
            if (prev) {
                if (bytes >= 100 * 1024 * 1024)
                    throw Error('发行文件超过 Git 单文件限制');
                await fs.promises.link(temp, target).catch(async (e: any) => {
                    if (
                        e.code !== 'EEXIST' ||
                        (await fileHash(target)) !== sha256
                    )
                        throw e;
                });
            }
            const retired = prev?.full?.parts || [];
            if (prev) delete prev.full;
            index.releases.push(r);
            await progress('回放校验发行包', 80);
            await loadEdition(db, 'verify', index.releases, async () => {});
            if (prev)
                await loadEdition(
                    db,
                    'patch_check',
                    index.releases,
                    async () => {},
                    prev.version,
                );
            await fs.promises.writeFile(
                tempIndex,
                JSON.stringify(index, null, 2) + '\n',
            );
            if ((await manifest()).releases.at(-1)?.sha256 !== prev?.sha256)
                throw Error('发行清单已变化，请刷新');
            await fs.promises.rename(
                tempIndex,
                path.join(root, 'release.json'),
            );
            const keep = new Set(full.parts.map((p) => p.file));
            for (const part of retired) {
                if (keep.has(part.file)) continue;
                const oldFile = path.join(root, part.file);
                if ((await fileHash(oldFile).catch(() => '')) === part.sha256)
                    await fs.promises.unlink(oldFile).catch(() => {});
            }
            return r;
        } finally {
            await fs.promises.rm(temp, { force: true });
            await fs.promises.rm(tempIndex, { force: true });
        }
    });
}
