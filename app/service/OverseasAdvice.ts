import { sourceKey, type OverseasRecord } from './OverseasPlan';
import { reviewHash } from './ChangeReview';

type Row = Record<string, any>;
export const EVIDENCE_SCHEMA = `CREATE TABLE IF NOT EXISTS region_overseas_evidence (
    country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
    fingerprint CHAR(64) NOT NULL, conclusion VARCHAR(32) NOT NULL, reason VARCHAR(512) NOT NULL,
    url VARCHAR(1024) NOT NULL, checked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(country_id,source_key,fingerprint)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
export const KEEP_SCHEMA = `CREATE TABLE IF NOT EXISTS region_overseas_keep (
    country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
    fingerprint CHAR(64) NOT NULL, decided_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(country_id,source_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
export type ProposalSelection = {
    category: string;
    key?: string;
    hash: string;
    keep?: boolean;
    additional?: { category: string; key?: string; hash: string }[];
    retire?: { key: string; fingerprint: string }[];
};
export const PROPOSAL_SCHEMA = `CREATE TABLE IF NOT EXISTS region_overseas_proposal (
    country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
    category VARCHAR(24) NOT NULL, fingerprint CHAR(64) NOT NULL, detail JSON NOT NULL,
    PRIMARY KEY(country_id,source_key), KEY category_idx(country_id,category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

export function conflictAdvice(kind: string, detail: Row) {
    if (kind === 'missing')
        return {
            category: 'defer',
            action: '保留并复查',
            confidence: '低',
            risk: '高',
            reason: '来源缺失不足以证明撤销，保留原编号和归属',
        };
    if (kind === 'local_changed')
        return {
            category: 'attention',
            action: '保留本地修改',
            confidence: '高',
            risk: '高',
            reason: '本地字段已被修改，采用来源会覆盖修改',
        };
    if (kind === 'identity')
        return {
            category: 'attention',
            action: '核对编号关联',
            confidence: '低',
            risk: '高',
            reason: '同名或编号相似，不能证明是同一个地区',
        };
    if (kind === 'source_disagreement')
        return {
            category: 'attention',
            action: '保留原归属',
            confidence: '低',
            risk: '高',
            reason: '来源对行政归属的判断不同',
        };
    if (kind === 'excluded')
        return {
            category: 'exclude',
            action: '不予收录',
            confidence: '高',
            risk: '低',
            reason: detail.description,
        };
    if (kind === 'historical')
        return {
            category: 'attention',
            action: '核查撤销或合并',
            confidence: '中',
            risk: '高',
            reason: '来源标记为历史区划，需确认下属地区去向',
        };
    return {
        category: 'defer',
        action: detail.local ? '保留并复查' : '暂缓新增',
        confidence: '低',
        risk: '高',
        reason: detail.description,
    };
}

export function coordinateShiftKm(row: Row | undefined, after: Row) {
    if (
        !row ||
        row.lat == null ||
        row.lng == null ||
        (after.lat == null && after.lng == null)
    )
        return 0;
    const radians = Math.PI / 180;
    const lat = Number(row.lat) * radians;
    const nextLat = Number(after.lat ?? row.lat) * radians;
    const deltaLng = (Number(after.lng ?? row.lng) - Number(row.lng)) * radians;
    const a =
        Math.sin((nextLat - lat) / 2) ** 2 +
        Math.cos(lat) * Math.cos(nextLat) * Math.sin(deltaLng / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(Math.min(1, a)));
}
const names = ['name_cn', 'name_en', 'name_local'];
export function proposeChanges(
    changes: Row[],
    locals: Row[],
    records: OverseasRecord[],
    associations: Row[],
) {
    const local = new Map(locals.map((r) => [Number(r.id), r]));
    const remote = new Map(records.map((r) => [sourceKey(r), r]));
    const sources = new Map<number, OverseasRecord[]>();
    for (const a of associations)
        if (typeof a.id === 'number' && !a.ignored && !a.record.deleted) {
            sources.set(a.id, [...(sources.get(a.id) || []), a.record]);
        }
    return changes.map((change) => {
        const row = local.get(change.id);
        const record = remote.get(change.key)!;
        const before: Row = {},
            after: Row = {};
        if (change.remove)
            for (const field of names)
                if (row?.[field]) {
                    before[field] = row[field];
                    after[field] = null;
                }
        const fields = change.fields || {
            parent_id: change.parent,
            level_type: change.level_type,
            ...Object.fromEntries(names.map((n) => [n, record?.[n]])),
            lat: record?.lat,
            lng: record?.lng,
        };
        for (const [field, value] of Object.entries(fields)) {
            if (value == null || row?.[field] === value) continue;
            before[field] = row?.[field] ?? null;
            after[field] = value;
        }
        const evidence = sources.get(change.id) || [record];
        const keys = Object.keys(after);
        const corroborated =
            keys.length > 0 &&
            keys.every(
                (field) =>
                    new Set(
                        evidence
                            .filter((r) => r[field] === after[field])
                            .map((r) => r.source),
                    ).size > 1,
            );
        const dependency = typeof after.parent_id === 'string';
        const structural =
            !!row && ('parent_id' in after || 'level_type' in after);
        const replacingName = !!row && names.some((n) => before[n] && after[n]);
        // OSM polygon label points can move substantially without a change in jurisdiction.
        // A five-kilometre shift requires a separate decision even if the source ID matches.
        const distanceKm = coordinateShiftKm(row, after);
        const largeShift = distanceKm > 5;
        const risk =
            structural || change.remove || largeShift || replacingName
                ? '高'
                : !row
                  ? '中'
                  : '低';
        const category = dependency
            ? 'dependent'
            : risk === '高'
              ? 'attention'
              : row
                ? 'update'
                : 'add';
        const action = change.remove
            ? '核查撤销或合并'
            : structural
              ? '调整行政关系'
              : !row
                ? '新增地区'
                : '更新信息';
        const reason = dependency
            ? '依赖尚未发布的父级'
            : change.remove
              ? '将移除已有地区'
              : structural
                ? '来源父级或层级发生变化'
                : largeShift
                  ? '坐标偏移较大'
                  : replacingName
                    ? '将替换已有名称'
                    : corroborated
                      ? '多个来源的变更字段一致'
                      : row
                        ? '来源编号匹配，行政关系一致'
                        : '来源层级和父级已匹配';
        const detail = {
            name:
                row?.name_cn ||
                row?.name_local ||
                row?.name_en ||
                record?.name_cn ||
                record?.name_local ||
                record?.name_en ||
                change.key,
            before,
            after,
            action,
            ...(largeShift
                ? { distanceKm: Number(distanceKm.toFixed(1)) }
                : {}),
            reason,
            risk,
            confidence: corroborated
                ? '高'
                : category === 'attention'
                  ? '低'
                  : '中',
            sources: evidence
                .filter(Boolean)
                .map((r) => ({ key: sourceKey(r), version: r.source_version })),
        };
        return {
            key: change.key,
            category,
            detail,
            fingerprint: reviewHash([change.key, change.id, detail]),
        };
    });
}
