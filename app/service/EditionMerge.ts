import type { DatabaseSync } from 'node:sqlite';
import { fields, decode, encode, Row, remapRows } from './EditionFiles';

export type Choice = 'local' | 'remote' | 'custom';
export type Decision = { choice: Choice; value?: string };
export type Issue = {
    id: number;
    name: string;
    field: string;
    base: any;
    local: any;
    remote: any;
    risk: boolean;
};
export type Mapping = [number, number][];
const highRisk = new Set([
    'code',
    'parent_id',
    'level_type',
    'geo_names_id',
    'record',
    'children',
    'identity',
]);
const label = (r: Row) => r.name_cn || r.name_en || r.name_local || r.code;
function custom(field: string, value: string) {
    if (
        ![
            'name_cn',
            'name_en',
            'name_local',
            'name_pinyin',
            'name_jianpin',
            'region_code',
            'phone_code',
            'utc',
            'lat',
            'lng',
        ].includes(field)
    )
        throw Error('此字段不支持自定义');
    if (typeof value !== 'string' || !value.trim())
        throw Error('请填写自定义值');
    if (field === 'lat' || field === 'lng') {
        const n = Number(value);
        if (!Number.isFinite(n) || Math.abs(n) > (field === 'lat' ? 90 : 180))
            throw Error('坐标超出范围');
        return n;
    }
    const max: Record<string, number> = {
        name_cn: 64,
        name_jianpin: 64,
        region_code: 32,
        phone_code: 32,
        utc: 6,
    };
    if (value.length > (max[field] || 128)) throw Error('自定义字段过长');
    return value.trim();
}
export function mergeFields(
    id: number,
    base: Row,
    local: Row,
    remote: Row,
    choose: (issue: Issue) => Decision | undefined,
) {
    const output = { ...local };
    let kept = false;
    for (const field of fields) {
        const b = base[field],
            l = local[field],
            r = remote[field];
        if (l === r) continue;
        if (l === b) {
            output[field] = r;
            continue;
        }
        if (r === b) {
            kept = true;
            continue;
        }
        const pick = choose({
            id,
            field,
            name: label(local),
            base: b,
            local: l,
            remote: r,
            risk: highRisk.has(field),
        });
        if (pick?.choice === 'remote') output[field] = r;
        else if (pick?.choice === 'custom')
            output[field] = custom(field, pick.value!);
        else kept = true;
    }
    if (!output.detail && fields.slice(9).some((k) => output[k] != null)) {
        output.detail = 1;
        output.capital ??= 0;
    }
    return { output, kept };
}
function maxId(db: DatabaseSync, table: string) {
    return Number(db.prepare('SELECT max(id) n FROM ' + table).get()!.n || 0);
}
// The publisher ID is a lineage key, never a requirement on the receiver's auto-increment sequence.
export function align(db: DatabaseSync, previous: Mapping) {
    const mapping = new Map(previous);
    let next =
        Math.max(maxId(db, 'local'), maxId(db, 'remote'), maxId(db, 'base')) +
        1;
    for (const n of mapping.values()) next = Math.max(next, n + 1);
    const occupied = new Set(mapping.values());
    const existing = db.prepare(
        "SELECT id FROM local WHERE json_extract(data,'$[1]')=?",
    );
    const geo = db.prepare(
        "SELECT id FROM local WHERE json_extract(data,'$[17]')=? LIMIT 2",
    );
    const hasLocal = db.prepare('SELECT 1 FROM local WHERE id=?');
    const owner = db.prepare('SELECT 1 FROM base WHERE id=?');
    const taken = new Set<number>();
    const addedByName = db.prepare(
        "SELECT id FROM local WHERE json_extract(data,'$[0]') IS ? AND json_extract(data,'$[2]')=? AND json_extract(data,'$[3]')=? LIMIT 3",
    );
    db.exec(
        "CREATE INDEX local_siblings ON local(json_extract(data,'$[0]'),json_extract(data,'$[2]'),json_extract(data,'$[3]'))",
    );
    const claim = (id: number): boolean =>
        occupied.has(id) || (!mapping.has(id) && !!owner.get(id));
    for (const row of db
        .prepare(
            'SELECT r.* FROM remote r LEFT JOIN base b ON r.id=b.id WHERE b.id IS NULL',
        )
        .iterate()) {
        const id = Number(row.id);
        const values = JSON.parse(String(row.data));
        const byCode = existing.get(values[1]);
        const byGeo = values[17] ? geo.all(values[17]) : [];
        const sibling =
            values[3] && !byCode && !byGeo.length
                ? addedByName
                      .all(
                          mapping.get(values[0]) ?? values[0],
                          values[2],
                          values[3],
                      )
                      .filter((r) => !claim(Number(r.id)))
                : [];
        const candidate = Number(
            (byGeo.length === 1
                ? byGeo[0]
                : byCode || (sibling.length === 1 ? sibling[0] : undefined)
            )?.id,
        );
        if (candidate && !claim(candidate) && !taken.has(candidate)) {
            if (id !== candidate) mapping.set(id, candidate);
            taken.add(candidate);
            occupied.add(candidate);
        } else if (occupied.has(id) || hasLocal.get(id)) {
            mapping.set(id, next);
            occupied.add(next++);
        }
    }
    if (!mapping.size) return [];
    if (new Set(mapping.values()).size !== mapping.size)
        throw Error('地区编号映射重复');
    remapRows(db, 'base', mapping);
    remapRows(db, 'remote', mapping);
    return [...mapping];
}
export function merge(
    db: DatabaseSync,
    decisions: Record<string, Decision> = {},
) {
    const totals = { added: 0, changed: 0, removed: 0, kept: 0, same: 0 };
    const issues: Issue[] = [];
    const choose = (issue: Issue) => {
        issues.push(issue);
        return decisions[issue.id + '/' + issue.field];
    };
    db.exec(
        'CREATE TABLE result(id INTEGER PRIMARY KEY,data TEXT NOT NULL);INSERT INTO result SELECT * FROM local;BEGIN',
    );
    const write = db.prepare('INSERT OR REPLACE INTO result VALUES(?,?)');
    const remove = db.prepare('DELETE FROM result WHERE id=?');
    const records = db.prepare(
        'SELECT b.id,b.data b,l.data l,r.data r FROM base b LEFT JOIN local l ON l.id=b.id LEFT JOIN remote r ON r.id=b.id WHERE b.data IS NOT r.data UNION ALL SELECT r.id,NULL,l.data,r.data FROM remote r LEFT JOIN local l ON l.id=r.id LEFT JOIN base b ON b.id=r.id WHERE b.id IS NULL',
    );
    for (const row of records.iterate()) {
        const id = Number(row.id);
        const b = row.b && decode(String(row.b)),
            l = row.l && decode(String(row.l)),
            r = row.r && decode(String(row.r));
        if (row.l === row.r) {
            totals.same++;
            continue;
        }
        let value = r;
        if (row.b !== row.l) {
            if (b && l && r) {
                const merged = mergeFields(id, b, l, r, choose);
                value = merged.output;
                if (merged.kept) totals.kept++;
            } else {
                const pick = choose({
                    id,
                    name: label(l || r || b),
                    field: b ? 'record' : 'identity',
                    base: b,
                    local: l,
                    remote: r,
                    risk: true,
                });
                if (pick?.choice !== 'remote') {
                    totals.kept++;
                    continue;
                }
            }
        }
        if (!value) {
            remove.run(id);
            totals.removed++;
        } else {
            const data = encode(value);
            if (data !== row.l) {
                write.run(id, data);
                if (l) totals.changed++;
                else totals.added++;
            }
        }
    }
    db.exec('COMMIT');
    // Retain the old parent if local-only children still depend on it. Never cascade a deletion.
    for (let pass = 0; pass < 64; pass++) {
        const missing = db
            .prepare(
                "SELECT DISTINCT json_extract(c.data,'$[0]') id FROM result c LEFT JOIN result p ON p.id=json_extract(c.data,'$[0]') WHERE p.id IS NULL AND json_extract(c.data,'$[0]') IS NOT NULL",
            )
            .all();
        if (!missing.length) break;
        for (const item of missing) {
            const id = Number(item.id);
            const old = db.prepare('SELECT data FROM local WHERE id=?').get(id);
            const incoming = db
                .prepare('SELECT data FROM remote WHERE id=?')
                .get(id);
            if (!old && !incoming) throw Error('更新将产生孤立地区');
            const name = label(decode(String((old || incoming)!.data)));
            const pick = choose({
                id,
                name,
                field: 'children',
                base: name,
                local: old ? name : null,
                remote: incoming ? name : null,
                risk: true,
            });
            if (pick && !(pick.choice === 'local' ? old : incoming))
                throw Error('请先迁移仍依赖此父级的下级地区：' + name);
            write.run(id, (old || incoming)!.data);
            if (old) {
                totals.removed--;
                totals.kept++;
            } else totals.added++;
        }
    }
    const duplicates = db
        .prepare(
            "SELECT json_extract(data,'$[1]') code FROM result GROUP BY 1 HAVING count(*)>1 LIMIT 1",
        )
        .get();
    if (duplicates && (!issues.length || Object.keys(decisions).length))
        throw Error('行政代码已占用，请先处理本地重复编号：' + duplicates.code);
    return { totals, issues };
}
