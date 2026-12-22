import { digest } from './OverseasQuota';

export type OverseasRecord = {
    source: 'geonames' | 'osm';
    external_id: string;
    feature?: string;
    parent?: string;
    parent_is_country?: boolean;
    country?: string;
    deleted?: boolean;
    issue?: string;
    geonames_id?: string;
    name_cn?: string;
    name_en?: string;
    name_local?: string;
    lat?: number;
    lng?: number;
    [key: string]: any;
};
export type CountryRules = {
    authority?: 'geonames';
    priority?: number;
    parents?: Record<string, number>;
    osm_extract?: string;
    levels?: Partial<Record<'osm' | 'geonames', Record<string, number>>>;
    owners?: Record<string, 'osm' | 'geonames'>;
};
export const sourceKey = (r: Pick<OverseasRecord, 'source' | 'external_id'>) =>
    `${r.source}:${r.external_id}`;
// Stable internal grades for successive GeoNames subdivisions. National overrides are explicit.
const geoGrades: Record<string, number> = {
    ADM1: 310,
    ADM2: 510,
    ADM3: 610,
    ADM4: 710,
    ADM5: 810,
};
const names = ['name_cn', 'name_en', 'name_local'] as const;
const baselineEqual = (key: string, a: any, b: any) =>
    ['lat', 'lng'].includes(key) &&
    typeof a === 'number' &&
    typeof b === 'number'
        ? Math.abs(a - b) <=
          Number.EPSILON * 8 * Math.max(1, Math.abs(a), Math.abs(b))
        : (a ?? null) === (b ?? null);
const view = (r: any) =>
    Object.fromEntries(
        ['parent_id', 'level_type', ...names, 'lat', 'lng'].map((k) => [
            k,
            r[k] ?? null,
        ]),
    );
export const parseJson = (v: any) =>
    typeof v === 'string' ? JSON.parse(v) : v;

/** Pure reconciliation: a missing source object never directly deletes a business node. */
export function planOverseas(
    country: any,
    locals: any[],
    records: OverseasRecord[],
    links: any[],
    rules: CountryRules = {},
    decisions: any[] = [],
) {
    const geoPrimary = rules.authority === 'geonames';
    if (geoPrimary)
        records = records
            .filter((r) => r.source === 'geonames')
            .map((row) => {
                let name = row.name_local?.trim();
                // Keep the constituent names when a Portuguese parish union exceeds VARCHAR(128).
                if (
                    row.country === 'PT' &&
                    name &&
                    name.length > 128 &&
                    name.startsWith('União das freguesias de ')
                ) {
                    name = name.replace(/\s+\([^()]+\)/g, '');
                }
                return name === row.name_local
                    ? row
                    : { ...row, name_local: name };
            });
    const localById = new Map<number, any>(
        locals.map((r) => [Number(r.id), r]),
    );
    const linkByKey = new Map(
        links.map((l) => [
            sourceKey(l),
            { ...l, baseline: parseJson(l.baseline) },
        ]),
    );
    const matched = new Map<string, number>();
    const reviewed: any[] = [];
    const conflicts: any[] = [],
        changes: any[] = [],
        associations: any[] = [];
    const recordByKey = new Map<string, OverseasRecord>();
    for (const r of records) {
        const key = sourceKey(r);
        if (recordByKey.has(key)) throw new Error(`来源对象重复: ${key}`);
        recordByKey.set(key, r);
    }
    const legacyIndex = new Map<string, any[]>(),
        nameIndex = new Map<string, Set<number>>();
    const countryNames = new Map<string, Set<number>>();
    const linksByRegion = new Map<number, any[]>(),
        childCounts = new Map<number, number>();
    const normalizedName = (name: string) =>
        name.normalize('NFKC').toLowerCase();
    for (const row of locals) {
        childCounts.set(
            Number(row.parent_id),
            (childCounts.get(Number(row.parent_id)) || 0) + 1,
        );
        for (const [source, id] of [
            ['geonames', row.geo_names_id],
            ['osm', row.osm_id],
        ])
            if (id) {
                const key = `${source}:${id}`;
                legacyIndex.set(key, [...(legacyIndex.get(key) || []), row]);
            }
        for (const n of names)
            if (row[n]) {
                const key = `${row.parent_id}:${row.level_type}:${normalizedName(row[n])}`;
                if (!nameIndex.has(key)) nameIndex.set(key, new Set());
                nameIndex.get(key)!.add(Number(row.id));
                if (geoPrimary) {
                    const normalized = normalizedName(row[n]);
                    if (!countryNames.has(normalized))
                        countryNames.set(normalized, new Set());
                    countryNames.get(normalized)!.add(Number(row.id));
                    const anyLevel = [
                        row.parent_id,
                        '*',
                        normalizedName(row[n]),
                    ].join(':');
                    if (!nameIndex.has(anyLevel))
                        nameIndex.set(anyLevel, new Set());
                    nameIndex.get(anyLevel)!.add(Number(row.id));
                }
            }
    }
    for (const link of links)
        linksByRegion.set(Number(link.region_id), [
            ...(linksByRegion.get(Number(link.region_id)) || []),
            link,
        ]);
    const legacy = (r: OverseasRecord) => {
        const candidates =
            legacyIndex.get(sourceKey(r)) ||
            (r.source === 'osm'
                ? legacyIndex.get(`osm:${r.external_id.split('/').at(-1)}`)
                : undefined) ||
            [];
        return candidates.filter(
            (row) =>
                r.source !== 'osm' ||
                r.deleted ||
                !(linksByRegion.get(Number(row.id)) || []).some(
                    (l) =>
                        l.source === 'osm' &&
                        /^(node|way|relation)\//.test(l.external_id) &&
                        l.external_id !== r.external_id,
                ),
        );
    };
    const aliasKeys = new Map<string, string[]>();
    for (const r of records) {
        const key = sourceKey(r),
            link = linkByKey.get(key);
        if (link && localById.has(Number(link.region_id)))
            matched.set(key, Number(link.region_id));
        else {
            const candidates = legacy(r);
            // Existing typed links take priority over the old untyped osm_id column.
            if (
                candidates.length === 1 &&
                !(linksByRegion.get(Number(candidates[0].id)) || []).some(
                    (l) =>
                        l.source === r.source &&
                        l.external_id !== r.external_id &&
                        !l.external_id.startsWith('unknown/') &&
                        !r.deleted,
                )
            ) {
                matched.set(key, Number(candidates[0].id));
            }
        }
        if (r.source === 'osm' && !r.deleted) {
            const id = r.external_id.split('/').at(-1)!;
            aliasKeys.set(id, [...(aliasKeys.get(id) || []), key]);
        }
    }
    for (const keys of aliasKeys.values())
        if (keys.length > 1) {
            const counts = new Map<number, number>();
            for (const key of keys)
                if (matched.has(key))
                    counts.set(
                        matched.get(key)!,
                        (counts.get(matched.get(key)!) || 0) + 1,
                    );
            for (const key of keys)
                if ((counts.get(matched.get(key)!) || 0) > 1)
                    matched.delete(key);
        }
    const features = new Map<string, Set<number>>(),
        owners = new Map<number, Map<string, number>>();
    for (const r of records) {
        const local = localById.get(matched.get(sourceKey(r))!);
        if (!local || r.deleted) continue;
        const feature = `${r.source}:${r.feature}`;
        if (!features.has(feature)) features.set(feature, new Set());
        features.get(feature)!.add(Number(local.level_type));
        const level = Number(local.level_type);
        if (!owners.has(level)) owners.set(level, new Map());
        owners
            .get(level)!
            .set(r.source, (owners.get(level)!.get(r.source) || 0) + 1);
    }
    // Only infer a missing grade when one native level and one existing local grade fit between known anchors.
    for (const source of ['osm', 'geonames'] as const) {
        const native = (feature: string) =>
            source === 'osm' && /^admin:\d+$/.test(feature)
                ? Number(feature.split(':')[1])
                : source === 'geonames' && /^ADM[1-5]$/.test(feature)
                  ? Number(feature.slice(3))
                  : null;
        const observed = [
            ...new Set(
                records
                    .filter(
                        (r) =>
                            r.source === source &&
                            !r.deleted &&
                            r.feature &&
                            native(r.feature) !== null,
                    )
                    .map((r) => r.feature!),
            ),
        ].sort((a, b) => native(a)! - native(b)!);
        const anchors = observed.filter(
            (f) =>
                features.get(source + ':' + f)?.size === 1 ||
                rules.levels?.[source]?.[f] !== undefined,
        );
        if (!anchors.length) continue;
        const localGrades = [
            ...new Set(
                locals
                    .filter((r) =>
                        source === 'osm' ? r.osm_id : r.geo_names_id,
                    )
                    .map((r) => Number(r.level_type)),
            ),
        ];
        const used = new Set(
            anchors.map(
                (f) =>
                    rules.levels?.[source]?.[f] ??
                    [...features.get(source + ':' + f)!][0],
            ),
        );
        for (const f of observed) {
            if (anchors.includes(f)) continue;
            const before = anchors
                    .filter((a) => native(a)! < native(f)!)
                    .at(-1),
                after = anchors.find((a) => native(a)! > native(f)!);
            const grade = (a: string | undefined, fallback: number) =>
                a
                    ? (rules.levels?.[source]?.[a] ??
                      [...features.get(source + ':' + a)!][0])
                    : fallback;
            const low = grade(before, 299),
                high = grade(after, 900);
            const free = localGrades.filter(
                (g) => !used.has(g) && g > low && g < high,
            );
            const siblings = observed.filter(
                (a) =>
                    !anchors.includes(a) &&
                    native(a)! > (before ? native(before)! : -1) &&
                    native(a)! < (after ? native(after)! : 100),
            );
            if (free.length === 1 && siblings.length === 1) {
                features.set(source + ':' + f, new Set([free[0]]));
                if (!owners.has(free[0])) owners.set(free[0], new Map());
                owners.get(free[0])!.set(source, 1);
                used.add(free[0]);
            }
        }
    }
    const levelFor = (r: OverseasRecord) => {
        const explicit = rules.levels?.[r.source]?.[r.feature!];
        if (explicit !== undefined) return explicit;
        if (geoPrimary) return geoGrades[r.feature || ''];
        const inferred = features.get(`${r.source}:${r.feature}`);
        return inferred?.size === 1 ? [...inferred][0] : undefined;
    };
    const ownerFor = (level: number) => {
        if (geoPrimary) return 'geonames';
        if (rules.owners?.[level]) return rules.owners[level];
        const counts = [...(owners.get(level) || new Map()).entries()].sort(
            (a, b) => b[1] - a[1],
        );
        return counts.length &&
            (counts.length === 1 || counts[0][1] > counts[1][1])
            ? counts[0][0]
            : undefined;
    };
    const decisionByKey = new Map(decisions.map((d) => [d.source_key, d]));
    const conflict = (
        r: OverseasRecord,
        local: any,
        kind: string,
        description: string,
        extra: any = {},
    ) => {
        const key = sourceKey(r);
        const detail = {
            description,
            local: local
                ? { ...view(local), id: local.id, code: local.code }
                : null,
            remote: r,
            ...extra,
        };
        const fingerprint = digest([key, local?.id, detail, rules]);
        reviewed.push({ source_key: key, kind, fingerprint, detail });
        const saved = decisionByKey.get(key);
        const decision = saved?.fingerprint === fingerprint ? saved : undefined;
        if (decision?.action === 'keep_local')
            return { action: 'keep_local', fingerprint };
        if (decision?.action === 'use_remote' && kind === 'local_changed')
            return { action: 'use_remote', fingerprint };
        if (decision?.action === 'delete_local' && extra.can_delete)
            return { action: 'delete_local', fingerprint };
        if (
            decision?.action === 'link' &&
            extra.candidates?.some(
                (id: number) => id === Number(decision.target_id),
            )
        )
            return {
                action: 'link',
                target_id: Number(decision.target_id),
                fingerprint,
            };
        conflicts.push({ source_key: key, kind, fingerprint, detail });
        return { action: 'pending', fingerprint };
    };
    const pending: OverseasRecord[] = [];
    for (const r of records) {
        const key = sourceKey(r),
            id = matched.get(key),
            local = localById.get(id!);
        if (geoPrimary && local && !r.deleted) {
            const ambiguous =
                legacy(r).some((candidate) => candidate.id !== local.id) ||
                (local.geo_names_id &&
                    String(local.geo_names_id) !== r.external_id);
            if (ambiguous) {
                matched.delete(key);
                const candidates = [
                    ...new Set([
                        Number(local.id),
                        ...legacy(r).map((row) => Number(row.id)),
                    ]),
                ];
                const decision = conflict(
                    r,
                    local,
                    'identity',
                    '旧库编号与来源关联不一致，请核对身份',
                    { candidates },
                );
                if (decision.action === 'link')
                    matched.set(key, decision.target_id!);
                continue;
            }
        }
        if (!local && !r.deleted && legacy(r).length) {
            const result = conflict(
                r,
                null,
                'identity',
                '旧来源编号缺少对象类型或对应多个本地节点，请确认关联',
                { candidates: legacy(r).map((l) => Number(l.id)) },
            );
            if (result.action === 'link') matched.set(key, result.target_id!);
        } else if (!local && !r.deleted) pending.push(r);
    }
    // Repeated passes resolve new parent records before their children; no guessed root fallback.
    const claimed = new Set(matched.values());
    const references = new Map<string, number | string>(matched);
    if (geoPrimary)
        for (const r of records) {
            if (r.deleted || r.issue || !/^ADM[1-5]$/.test(r.feature || ''))
                references.delete(sourceKey(r));
        }
    const countryCode = country.name_local;
    // A stable Japanese town block can retain its local grade only under the same verified municipality.
    const stableBlock = (r: OverseasRecord, local: any, parent: unknown) =>
        countryCode === 'JP' &&
        r.source === 'osm' &&
        r.feature === 'admin:9' &&
        local.level_type === 810 &&
        parent === Number(local.parent_id) &&
        !!r.name_local &&
        r.name_local === local.name_local;
    for (const [key, id] of Object.entries(rules.parents || {}))
        if (Number(id) === Number(country.id) || localById.has(Number(id)))
            references.set(key, Number(id));
    const siblingNames = new Map<string, number>();
    if (geoPrimary) {
        for (const record of records) {
            if (record.deleted || !/^ADM[1-5]$/.test(record.feature || ''))
                continue;
            for (const name of new Set(
                names.map((k) => record[k]).filter(Boolean),
            )) {
                const index = [record.parent || '', normalizedName(name!)].join(
                    ':',
                );
                siblingNames.set(index, (siblingNames.get(index) || 0) + 1);
            }
        }
    }
    let skipped = 0;
    for (let pass = 0; pending.length && pass <= records.length; pass++) {
        let progress = false;
        for (let i = pending.length - 1; i >= 0; i--) {
            const r = pending[i],
                key = sourceKey(r),
                level = levelFor(r);
            if (
                countryCode === 'US' &&
                r.source === 'osm' &&
                r.feature === 'admin:10' &&
                /\b(?:LRSA|Limited Road Service Area|Condos|Condominiums)$/i.test(
                    r.name_local || r.name_en || '',
                )
            ) {
                conflict(
                    r,
                    null,
                    'excluded',
                    '美国道路服务区或住宅项目，不建议作为行政区收录',
                );
                pending.splice(i, 1);
                continue;
            }
            if (!level || ownerFor(level) !== r.source || r.deleted) {
                pending.splice(i, 1);
                skipped++;
                continue;
            }
            const parent = r.parent_is_country
                ? Number(country.id)
                : references.get(r.parent!);
            if (parent === undefined || r.issue) continue;
            const parentLevel =
                parent === Number(country.id)
                    ? Number(country.level_type)
                    : geoPrimary && r.parent && recordByKey.has(r.parent)
                      ? levelFor(recordByKey.get(r.parent)!)
                      : typeof parent === 'number'
                        ? Number(localById.get(parent)?.level_type)
                        : levelFor(recordByKey.get(parent)!);
            const invalidName =
                !names.some((n) => r[n]) ||
                names.some(
                    (n) =>
                        r[n] &&
                        (typeof r[n] !== 'string' ||
                            r[n]!.length > (n === 'name_cn' ? 64 : 128)),
                );
            const invalidCoordinates = ['lat', 'lng'].some(
                (n) =>
                    r[n] !== undefined &&
                    r[n] !== null &&
                    (!Number.isFinite(r[n]) ||
                        Math.abs(r[n]) > (n === 'lat' ? 90 : 180)),
            );
            if (
                !parentLevel ||
                (geoPrimary ? parentLevel >= level : parentLevel > level) ||
                invalidName ||
                invalidCoordinates
            ) {
                conflict(
                    r,
                    null,
                    'mapping',
                    invalidName
                        ? '新地区缺少有效名称或名称过长'
                        : invalidCoordinates
                          ? '来源坐标错误'
                          : '新地区父级与子级层级顺序无效',
                );
                pending.splice(i, 1);
                progress = true;
                continue;
            }
            const lookupLevel = geoPrimary ? '*' : level;
            const sameName = [
                ...new Set(
                    names.flatMap((n) =>
                        r[n]
                            ? [
                                  ...(nameIndex.get(
                                      `${parent}:${lookupLevel}:${normalizedName(r[n]!)}`,
                                  ) || []),
                              ]
                            : [],
                    ),
                ),
            ].map((id) => localById.get(id));
            // An extra legacy grouping (e.g. Metropolitan France) can hide a whole
            // branch. Stop at the ambiguous ancestor rather than inserting a second tree.
            const acrossParents =
                geoPrimary && !sameName.length && r.feature === 'ADM1';
            if (acrossParents) {
                const ids = new Set(
                    names.flatMap((n) =>
                        r[n]
                            ? [
                                  ...(countryNames.get(normalizedName(r[n]!)) ||
                                      []),
                              ]
                            : [],
                    ),
                );
                for (const id of ids)
                    if (!claimed.has(id)) sameName.push(localById.get(id));
            }
            if (geoPrimary && !acrossParents && sameName.length === 1) {
                const candidate = sameName[0];
                const common = new Set(
                    names
                        .filter(
                            (n) =>
                                candidate[n] &&
                                r[n] &&
                                normalizedName(candidate[n]) ===
                                    normalizedName(r[n]!),
                        )
                        .map((n) => normalizedName(r[n]!)),
                );
                const unique = [...common].every(
                    (n) =>
                        siblingNames.get([r.parent || '', n].join(':')) === 1,
                );
                const near =
                    [candidate.lat, candidate.lng, r.lat, r.lng].every(
                        Number.isFinite,
                    ) &&
                    Math.hypot(candidate.lat - r.lat!, candidate.lng - r.lng!) <
                        0.01;
                const id = Number(candidate.id);
                if (
                    unique &&
                    (common.size >= 2 || (near && common.size === 1)) &&
                    !claimed.has(id) &&
                    !candidate.geo_names_id &&
                    !(linksByRegion.get(id) || []).some(
                        (l) => l.source === 'geonames',
                    )
                ) {
                    claimed.add(id);
                    matched.set(key, id);
                    references.set(key, id);
                    pending.splice(i, 1);
                    progress = true;
                    continue;
                }
            }
            if (sameName.length) {
                const result = conflict(
                    r,
                    null,
                    'identity',
                    acrossParents
                        ? '同名一级区划位于旧库其他层级，请核实归属'
                        : '来源出现新的编号，但本地已有同名地区；请确认关联或忽略',
                    { candidates: sameName.map((l) => Number(l.id)) },
                );
                if (result.action === 'link') {
                    matched.set(key, result.target_id!);
                    references.set(key, result.target_id!);
                } else if (result.action === 'keep_local') {
                    // An ignored unlinked candidate remains in the decision ledger.
                }
            } else {
                const geoMatches = r.geonames_id
                    ? legacyIndex.get('geonames:' + r.geonames_id)
                    : [];
                const existingGeo =
                    geoMatches?.length === 1 ? geoMatches[0] : undefined;
                if (existingGeo) {
                    if (
                        existingGeo.parent_id !== parent ||
                        Number(existingGeo.level_type) !== level
                    ) {
                        conflict(
                            r,
                            existingGeo,
                            'identity',
                            '跨来源编号匹配，但层级或父级不一致',
                        );
                    } else {
                        matched.set(key, Number(existingGeo.id));
                        references.set(key, Number(existingGeo.id));
                    }
                } else {
                    references.set(key, key);
                    changes.push({ key, parent, level_type: level, record: r });
                }
            }
            pending.splice(i, 1);
            progress = true;
        }
        if (!progress) break;
    }
    for (const r of pending)
        conflict(
            r,
            null,
            'parent',
            r.issue || '新地区父级未匹配，不能自动新增',
        );
    const chosen = new Map<number, OverseasRecord[]>();
    for (const r of records) {
        const id = matched.get(sourceKey(r));
        if (id !== undefined) chosen.set(id, [...(chosen.get(id) || []), r]);
    }
    for (const [id, candidates] of chosen) {
        const local = localById.get(id)!;
        const active = candidates.filter((r) => !r.deleted);
        active.sort(
            (a, b) =>
                Number(b.source === ownerFor(Number(local.level_type))) -
                Number(a.source === ownerFor(Number(local.level_type))),
        );
        const primary = active[0];
        if (!primary) {
            for (const r of candidates) {
                const key = sourceKey(r),
                    link = linkByKey.get(key);
                if (link?.ignored_hash === digest(r)) continue;
                const canDelete =
                    !childCounts.has(id) &&
                    !(linksByRegion.get(id) || []).some(
                        (l) => l.source !== r.source,
                    );
                const result = conflict(
                    r,
                    local,
                    'missing',
                    r.issue || '来源缺少该对象，不能直接视为行政撤销',
                    { can_delete: canDelete },
                );
                if (result.action === 'delete_local')
                    changes.push({ key, id, remove: true });
                if (
                    result.action === 'keep_local' ||
                    result.action === 'delete_local'
                )
                    associations.push({
                        record: r,
                        id,
                        ignored: digest(r),
                        baseline: view(local),
                    });
            }
            continue;
        }
        const fields: any = {},
            parentValues = new Set<number | string>();
        let blocked = false;
        for (const r of active) {
            const key = sourceKey(r),
                link = linkByKey.get(key);
            if (link?.ignored_hash === digest(r)) continue;
            const place = /^(PPL(?!H|Q)|place:)/.test(r.feature || '');
            const parent = place
                ? Number(local.parent_id)
                : r.parent_is_country
                  ? Number(country.id)
                  : references.get(r.parent!);
            if (
                r.source === 'geonames' &&
                /^ADM[1-5]H$/.test(r.feature || '')
            ) {
                conflict(r, local, 'historical', '来源已标记为历史区划');
                blocked = true;
                continue;
            }
            const level =
                place || stableBlock(r, local, parent)
                    ? Number(local.level_type)
                    : levelFor(r);
            let issue =
                (place &&
                /^无法唯一确定 (GeoNames|OSM) 行政父级$/.test(r.issue || '')
                    ? ''
                    : r.issue) ||
                (!level
                    ? '来源层级尚未校准'
                    : parent === undefined
                      ? '来源父级尚未匹配'
                      : '');

            if (geoPrimary && !place && parent !== undefined && !issue) {
                const grade = r.parent_is_country
                    ? Number(country.level_type)
                    : r.parent && recordByKey.has(r.parent)
                      ? levelFor(recordByKey.get(r.parent)!)
                      : Number(localById.get(Number(parent))?.level_type);
                if (!grade || grade >= level! || parent === id)
                    issue = '父级和子级层级顺序无效';
            }
            if (
                !geoPrimary &&
                !issue &&
                parent !== undefined &&
                typeof parent === 'number'
            ) {
                const p =
                    parent === Number(country.id)
                        ? country
                        : localById.get(parent);
                if (!p || Number(p.level_type) > level!)
                    issue = '父级和子级层级顺序无效';
            }
            if (!issue && parent !== undefined) parentValues.add(parent);
            const values: any = {
                ...(parent === undefined ? {} : { parent_id: parent }),
                ...(level ? { level_type: level } : {}),
            };
            for (const n of names)
                if (r[n]) {
                    if (r[n]!.length > (n === 'name_cn' ? 64 : 128))
                        issue = '来源名称超过字段长度，需人工处理';
                    else values[n] = r[n];
                }
            for (const n of ['lat', 'lng'])
                if (r[n] !== undefined && r[n] !== null) {
                    if (
                        !Number.isFinite(r[n]) ||
                        Math.abs(r[n]) > (n === 'lat' ? 90 : 180)
                    )
                        issue = '来源坐标错误';
                    else values[n] = r[n];
                }
            if (issue) {
                const result = conflict(r, local, 'mapping', issue);
                if (result.action === 'keep_local')
                    associations.push({
                        record: r,
                        id,
                        ignored: digest(r),
                        baseline: view(local),
                    });
                else blocked = true;
                continue;
            }
            const baseline = link?.baseline;
            const localChanges = Object.keys(values).filter(
                (k) =>
                    baseline &&
                    values[k] !== local[k] &&
                    !baselineEqual(k, local[k], baseline[k]),
            );
            if (localChanges.length) {
                const result = conflict(
                    r,
                    local,
                    'local_changed',
                    '本地数据与上次导入结果不同，请选择保留本地或采用来源',
                    { fields: localChanges, baseline },
                );
                if (result.action === 'keep_local') {
                    associations.push({
                        record: r,
                        id,
                        ignored: digest(r),
                        baseline: view(local),
                    });
                    continue;
                }
                if (result.action !== 'use_remote') {
                    blocked = true;
                    continue;
                }
            }
            for (const [k, v] of Object.entries(values))
                if (
                    fields[k] === undefined ||
                    (k === 'name_en'
                        ? r.source === 'geonames'
                        : k === 'name_local'
                          ? r.source === 'osm'
                          : r === primary)
                )
                    fields[k] = v;
            associations.push({ record: r, id, ignored: null });
        }
        if (parentValues.size > 1) {
            const result = conflict(
                primary,
                local,
                'source_disagreement',
                '两个来源的父级不一致，需要先校准来源映射',
            );
            if (result.action !== 'keep_local') blocked = true;
            else {
                blocked = true;
                for (const r of active)
                    associations.push({
                        record: r,
                        id,
                        ignored: digest(r),
                        baseline: view(local),
                    });
            }
        }
        if (
            !blocked &&
            Object.keys(fields).some(
                (k) => (fields[k] ?? null) !== (local[k] ?? null),
            )
        )
            changes.push({ key: sourceKey(primary), id, fields });
    }
    // Only validated new records receive source associations.
    for (const c of changes.filter((c) => !c.id)) {
        const r = c.record;
        associations.push({ record: r, id: c.key, ignored: null });
    }
    const calibration: CountryRules = {
        levels: { osm: {}, geonames: {} },
        owners: {},
    };
    for (const [key, values] of features)
        if (values.size === 1) {
            const separator = key.indexOf(':');
            calibration.levels![key.slice(0, separator) as 'osm' | 'geonames']![
                key.slice(separator + 1)
            ] = [...values][0];
        }
    for (const level of owners.keys())
        if (ownerFor(level))
            calibration.owners![String(level)] = ownerFor(level);
    return {
        changes,
        conflicts,
        reviewed,
        associations,
        calibration,
        inferred_levels: Object.fromEntries(
            [...features].map(([k, v]) => [k, [...v]]),
        ),
        skipped,
    };
}
