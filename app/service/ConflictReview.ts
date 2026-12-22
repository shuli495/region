import { parseReview, reviewHash } from './ChangeReview';

export async function regionDescriptions(db: any, ids: number[]) {
    const unique = [
        ...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0)),
    ];
    if (!unique.length) return {} as Record<string, any>;
    const [rows] = await db.query(
        `WITH RECURSIVE paths AS (
        SELECT id AS origin,id,parent_id,CAST(COALESCE(name_cn,name_en,name_local,code) AS CHAR(4096)) AS path,0 AS steps FROM region WHERE id IN (?)
        UNION ALL SELECT p.origin,r.id,r.parent_id,CONCAT(COALESCE(r.name_cn,r.name_en,r.name_local,r.code),' / ',p.path),p.steps+1 FROM paths p JOIN region r ON r.id=p.parent_id WHERE p.steps<20
    ) SELECT p.origin,p.path,r.id,r.parent_id,r.code,r.level_type,r.name_cn,r.name_en,r.name_local FROM paths p JOIN region r ON r.id=p.origin WHERE p.parent_id IS NULL`,
        [unique],
    );
    return Object.fromEntries(rows.map((r: any) => [r.origin, r]));
}

export async function conflictRows(
    db: any,
    source: string,
    key: string,
    query: any = {},
) {
    const overseas = source === 'overseas';
    if (!overseas && (source !== 'mca' || !/^\d+$/.test(key)))
        throw new Error('同步范围错误');
    if (
        overseas &&
        (!/^[A-Z]{2}$/.test(key) || ['CN', 'HK', 'MO', 'TW'].includes(key))
    )
        throw new Error('国家代码错误');
    const action = overseas ? 'action' : 'resolution';
    const params: any[] = [key];
    const where = ['c.active=1', overseas ? 'j.country_code=?' : 'c.version=?'];
    const state = query.state || 'pending';
    if (!['pending', 'resolved', 'all'].includes(state))
        throw new Error('筛选状态错误');
    if (state !== 'all')
        where.push(`c.${action} IS ${state === 'pending' ? '' : 'NOT '}NULL`);
    if (query.kind) {
        where.push('c.kind=?');
        params.push(String(query.kind));
    }
    if (query.parent) {
        where.push("JSON_UNQUOTE(JSON_EXTRACT(c.detail,'$.remote.parent'))=?");
        params.push(String(query.parent));
    }
    if (overseas && query.category) {
        where.push(
            "JSON_UNQUOTE(JSON_EXTRACT(c.detail,'$.advice.category'))=?",
        );
        params.push(query.category);
    }
    const from = overseas
        ? 'region_overseas_conflict c JOIN region_overseas_job j ON j.country_id=c.country_id LEFT JOIN region_overseas_evidence e ON e.country_id=c.country_id AND e.source_key=c.source_key AND e.fingerprint=c.fingerprint'
        : 'region_sync_conflict c';
    const identity = overseas ? 'source_key' : 'code';
    const columns = query.metadata
        ? `c.${identity},${overseas ? "JSON_UNQUOTE(JSON_EXTRACT(c.detail,'$.advice.category')) AS category," : ''}c.kind,c.fingerprint,c.${action},${overseas ? 'c.target_id' : 'NULL AS target_id'},JSON_UNQUOTE(JSON_EXTRACT(c.detail,'$.remote.parent')) AS parent_key,${overseas ? "JSON_UNQUOTE(JSON_EXTRACT(c.detail,'$.can_delete'))='true'" : "c.kind<>'ambiguous_source'"} AS can_delete,COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(c.detail,'$.subtree_nodes')) AS UNSIGNED),1) AS impact_nodes`
        : overseas
          ? 'c.*,e.reason,e.conclusion,e.url'
          : 'c.*';
    const paging = query.page
        ? ` LIMIT 50 OFFSET ${(Number(query.page) - 1) * 50}`
        : '';
    const [rows] = await db.execute(
        `SELECT ${columns} FROM ${from} WHERE ${where.join(' AND ')} ORDER BY ${overseas ? 'e.checked_at DESC,' : ''}c.${identity}${paging}`,
        params,
    );
    return rows.map((r: any) => ({
        ...r,
        key: r[identity],
        action: r[action],
        detail: parseReview(r.detail),
    }));
}

export async function conflictPage(
    db: any,
    source: string,
    key: string,
    query: any,
) {
    const page = Number(query.page || 1),
        size = 50;
    if (!Number.isSafeInteger(page) || page < 1)
        throw new Error('分页参数错误');
    // A selection is tied to this exact set of identities, fingerprints and decisions.
    // No automatic refresh may silently include newly discovered conflicts.
    const all = await conflictRows(db, source, key, {
        state: 'all',
        metadata: true,
    });
    const filtered = all.filter(
        (r: any) =>
            (!query.kind || r.kind === query.kind) &&
            (source !== 'overseas' ||
                !query.category ||
                r.category === query.category) &&
            (!query.parent || r.parent_key === query.parent) &&
            (query.state === 'all' ||
                (query.state === 'resolved' ? Boolean(r.action) : !r.action)),
    );
    const currentPage = Math.min(
        page,
        Math.max(1, Math.ceil(filtered.length / size)),
    );
    const rows = await conflictRows(db, source, key, {
        ...query,
        page: currentPage,
    });
    const ids = rows.flatMap((r: any) => [
        Number(r.detail.local?.id),
        Number(r.detail.local?.parent_id),
        ...(r.detail.candidates || []),
    ]);
    const parentTargets: Record<string, number> = {};
    let countryId = 0;
    if (source === 'overseas') {
        const [[country]] = await db.execute(
            'SELECT country_id FROM region_overseas_job WHERE country_code=?',
            [key],
        );
        countryId = Number(country?.country_id || 0);
        const [mappings] = await db.execute(
            "SELECT source_key,target_id FROM region_overseas_parent_map WHERE country_id=? UNION ALL SELECT CONCAT(source,':',external_id),region_id FROM region_overseas_link WHERE country_id=?",
            [countryId, countryId],
        );
        for (const mapping of mappings)
            parentTargets[mapping.source_key] = Number(mapping.target_id);
        ids.push(
            countryId,
            ...rows.map((r: any) => parentTargets[r.detail.remote?.parent]),
        );
    }
    const descriptions = await regionDescriptions(db, ids);
    for (const r of rows) {
        r.detail.local_path = descriptions[r.detail.local?.id]?.path;
        r.detail.remote_parent_path =
            descriptions[
                r.detail.remote?.parent_is_country
                    ? countryId
                    : parentTargets[r.detail.remote?.parent]
            ]?.path;
        r.detail.parent_path = descriptions[r.detail.local?.parent_id]?.path;
        r.detail.candidate_nodes = (r.detail.candidates || []).map(
            (id: number) => descriptions[id] || { id },
        );
    }
    const kinds: Record<string, number> = {},
        parents: Record<string, number> = {};
    for (const r of all.filter((r: any) => !r.action)) {
        kinds[r.kind] = (kinds[r.kind] || 0) + 1;
        if (r.parent_key)
            parents[r.parent_key] = (parents[r.parent_key] || 0) + 1;
    }
    return {
        records: rows,
        total: filtered.length,
        pages: Math.max(1, Math.ceil(filtered.length / size)),
        page: currentPage,
        pending: all.filter((r: any) => !r.action).length,
        resolved: all.filter((r: any) => r.action).length,
        kinds,
        parents,
        all_can_delete:
            filtered.length > 0 &&
            filtered.every((r: any) => Boolean(Number(r.can_delete))),
        impact_nodes: filtered.reduce(
            (sum: number, r: any) => sum + Number(r.impact_nodes),
            0,
        ),
        selection_hash: reviewHash(
            filtered.map((r: any) => [
                r.key,
                r.fingerprint,
                r.action,
                r.target_id ?? null,
            ]),
        ),
    };
}

export async function selectedConflicts(
    db: any,
    source: string,
    key: string,
    input: any,
) {
    if (!['mca', 'overseas'].includes(source)) throw new Error('同步来源错误');
    if (input.selection === 'all') {
        const rows = await conflictRows(db, source, key, {
            ...input.filter,
            metadata: true,
        });
        const hash = reviewHash(
            rows.map((r: any) => [
                r.key,
                r.fingerprint,
                r.action,
                r.target_id ?? null,
            ]),
        );
        if (hash !== input.selection_hash)
            throw new Error('筛选结果已变化，请刷新后重新选择全部');
        return rows.map((r: any) => ({
            key: r.key,
            fingerprint: r.fingerprint,
            expected_action: r.action ?? null,
        }));
    }
    if (
        !Array.isArray(input.items) ||
        !input.items.length ||
        input.items.length > 1000 ||
        new Set(input.items.map((r: any) => r?.key)).size !==
            input.items.length ||
        input.items.some(
            (r: any) =>
                typeof r?.key !== 'string' ||
                !/^[a-f0-9]{64}$/.test(r.fingerprint),
        )
    )
        throw new Error('请选择1-1000项，或选择当前筛选结果全部');
    return input.items;
}
