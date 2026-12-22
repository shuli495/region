'use client';

import { useEffect, useState } from 'react';
import { useI18n } from './I18n';
import Modal from './Modal';

type Row = Record<string, any>;
type API = (path: string, body?: unknown) => Promise<any>;
const fields: Record<string, string> = {
    name_cn: '中文名称',
    name_en: '英文名称',
    name_local: '本地名称',
    name_pinyin: '拼音',
    name_jianpin: '简拼',
    code: '行政代码',
    parent_id: '父级',
    level_type: '行政层级',
    depth: '层级深度',
    has_children: '包含下级',
    lat: '纬度',
    lng: '经度',
    region_code: '地区代码',
    phone_code: '电话区号',
    zone: '时区',
    utc: 'UTC 偏移',
    capital: '首府',
    osm_id: 'OSM 编号',
    geo_names_id: 'GeoNames 编号',
};
const kinds: Record<string, string> = {
    excluded: '范围外对象',
    historical: '历史行政区',
    local_changed: '本地与来源不同',
    parent: '父级未匹配',
    mapping: '来源映射需核对',
    identity: '地区身份需确认',
    source_disagreement: '多个来源不一致',
    missing: '来源未找到',
    deleted: '来源未找到',
    remote_missing: '来源未找到',
    ambiguous_source: '来源名称不一致',
};
const actions: Record<string, string> = {
    keep_local: '保留当前数据',
    use_remote: '采用来源数据',
    delete_local: '确认删除',
    replace_code: '采用新代码',
    link: '关联已有地区',
    reset: '撤销决定',
};

export function SourceLink({ sourceKey }: { sourceKey: string }) {
    const { t } = useI18n();
    const [source, id] = sourceKey.split(':');
    const osm = source === 'osm' && /^(node|way|relation)\/\d+$/.test(id);
    const geo = source === 'geonames' && /^\d+$/.test(id);
    if (!osm && !geo) return <code>{sourceKey}</code>;
    const url = osm
        ? `https://www.openstreetmap.org/${id}/history`
        : `https://www.geonames.org/${id}`;
    return (
        <a href={url} target="_blank" rel="noreferrer">
            {id} · {t(osm ? '来源历史' : '查看来源')}
        </a>
    );
}

export function FieldDiff({
    before = {},
    after = {},
    baseline,
    partial = false,
    afterLabel = '拟采用数据',
}: {
    before?: Row | null;
    after?: Row | null;
    baseline?: Row;
    partial?: boolean;
    afterLabel?: string;
}) {
    const { t } = useI18n();
    const keys = Object.keys(fields).filter(
        (k) =>
            (!partial || Object.hasOwn(after || {}, k)) &&
            JSON.stringify(before?.[k] ?? null) !==
                JSON.stringify(after?.[k] ?? null),
    );
    const value = (v: any) =>
        v === null || v === undefined || v === '' ? t('未提供') : String(v);
    return keys.length ? (
        <div className="diff-scroll">
            <table className="field-diff">
                <thead>
                    <tr>
                        <th>{t('字段')}</th>
                        {baseline && <th>{t('上次同步值')}</th>}
                        <th>{t('当前数据')}</th>
                        <th>{t(afterLabel)}</th>
                    </tr>
                </thead>
                <tbody>
                    {keys.map((k) => (
                        <tr key={k}>
                            <th>{t(fields[k])}</th>
                            {baseline && <td>{value(baseline[k])}</td>}
                            <td className="diff-before">
                                {value(before?.[k])}
                            </td>
                            <td className="diff-after">{value(after?.[k])}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    ) : (
        <p className="muted">
            {t('字段值没有变化，请核对来源关联和行政归属。')}
        </p>
    );
}

export function ConflictWorkspace({
    source,
    scope,
    title,
    api,
    refresh,
    close,
    onPreview,
    onAdvice,
}: {
    source: 'mca' | 'overseas';
    scope: string;
    title: string;
    api: API;
    refresh: () => Promise<void>;
    close: () => void;
    onPreview: (id: string) => void;
    onAdvice?: () => void;
}) {
    const { t } = useI18n();
    const [data, setData] = useState<Row | null>(null),
        [kind, setKind] = useState(''),
        [parent, setParent] = useState(''),
        [state, setState] = useState('pending'),
        [page, setPage] = useState(1),
        [revision, setRevision] = useState(0);
    const [selection, setSelection] = useState<Row[]>([]),
        [allHash, setAllHash] = useState(''),
        [busy, setBusy] = useState(false),
        [loading, setLoading] = useState(true),
        [error, setError] = useState(''),
        [notice, setNotice] = useState('');
    const [mapping, setMapping] = useState<Row | null>(null),
        [keyword, setKeyword] = useState(''),
        [candidates, setCandidates] = useState<Row[]>([]),
        [target, setTarget] = useState('');
    const [category, setCategory] = useState('');
    useEffect(() => {
        let active = true;
        setLoading(true);
        const query = new URLSearchParams({
            source,
            key: scope,
            category,
            kind,
            parent,
            state,
            page: String(page),
        });
        void api(`/version/reviews/conflicts?${query}`)
            .then((r) => {
                if (active) {
                    setData(r);
                    if (r.page !== page) setPage(r.page);
                }
            })
            .catch((e) => {
                if (active) setError(e.message);
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
        };
    }, [api, source, scope, category, kind, parent, state, page, revision]);
    const resetSelection = () => {
        setSelection([]);
        setAllHash('');
    };
    async function decide(action: string, item?: Row, extra: Row = {}) {
        const items = item
            ? [
                  {
                      key: item.key,
                      fingerprint: item.fingerprint,
                      expected_action: item.action ?? null,
                  },
              ]
            : selection.map((r) => ({
                  key: r.key,
                  fingerprint: r.fingerprint,
                  expected_action: r.action ?? null,
              }));
        const count = item ? 1 : allHash ? data?.total : items.length;
        if (
            action === 'delete_local' &&
            !confirm(
                t(
                    '将为 {0} 项保存删除决定，涉及 {1} 个节点（含后代）。发布前可撤销。',
                    count,
                    item
                        ? item.detail?.subtree_nodes || 1
                        : allHash
                          ? data?.impact_nodes
                          : selection.reduce(
                                (sum, r) =>
                                    sum + Number(r.detail?.subtree_nodes || 1),
                                0,
                            ),
                ),
            )
        )
            return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            const result = await api('/version/reviews/decide', {
                source,
                key: scope,
                action,
                ...extra,
                ...(!item && allHash
                    ? {
                          selection: 'all',
                          selection_hash: allHash,
                          filter: { kind, parent, state, category },
                      }
                    : { items }),
            });
            setNotice(
                t(
                    '已保存 {0} 项，未成功 {1} 项。决定尚未生效。',
                    result.saved,
                    result.failed.length,
                ),
            );
            if (result.failed.length) setError(result.failed[0].message);
            if (result.recheck_error) setError(result.recheck_error);
            resetSelection();
            setRevision((v) => v + 1);
            await refresh();
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    const selectedRows = selection;
    const picked = allHash ? data?.total : selection.length;
    const supportsRemote =
        (!allHash &&
            selectedRows.length > 0 &&
            selectedRows.every((r: Row) => r.kind === 'local_changed')) ||
        Boolean(allHash && kind === 'local_changed');
    const canDelete = allHash
        ? data?.all_can_delete
        : selection.length > 0 &&
          selection.every(
              (r) =>
                  r.detail?.can_delete ||
                  (source === 'mca' && r.kind !== 'ambiguous_source'),
          );
    return (
        <Modal
            wide
            className="review-workspace"
            busy={busy}
            close={close}
            label="review-conflicts-title"
        >
            <div className="panel-title">
                <div>
                    <h2 id="review-conflicts-title">
                        {title} · {t('处理冲突')}
                    </h2>
                    <p>
                        {t(
                            '待处理 {0} 项 · 已决定 {1} 项',
                            data?.pending || 0,
                            data?.resolved || 0,
                        )}
                    </p>
                </div>
                <button onClick={close} disabled={busy}>
                    {t('关闭')}
                </button>
            </div>
            {data?.pending > 0 && (
                <p className="review-explainer">{t('核对差异 → 预览并发布')}</p>
            )}
            <div className="review-filters">
                {source === 'overseas' && (
                    <label>
                        {t('处理')}
                        <select
                            disabled={busy}
                            value={category || ''}
                            onChange={(e) => {
                                setCategory(e.target.value);
                                setPage(1);
                                resetSelection();
                            }}
                        >
                            <option value="">{t('全部')}</option>
                            <option value="attention">{t('需要关注')}</option>
                            <option value="defer">{t('暂缓处理')}</option>
                            <option value="exclude">{t('不予收录')}</option>
                        </select>
                    </label>
                )}
                <label>
                    {t('问题类型')}
                    <select
                        disabled={busy}
                        value={kind}
                        onChange={(e) => {
                            setKind(e.target.value);
                            setPage(1);
                            resetSelection();
                        }}
                    >
                        <option value="">{t('全部类型')}</option>
                        {Object.entries(data?.kinds || {}).map(([k, n]) => (
                            <option key={k} value={k}>
                                {t(kinds[k] || k)} ({String(n)})
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    {t('处理进度')}
                    <select
                        disabled={busy}
                        value={state}
                        onChange={(e) => {
                            setState(e.target.value);
                            setPage(1);
                            resetSelection();
                        }}
                    >
                        <option value="pending">{t('待处理')}</option>
                        <option value="resolved">{t('已决定')}</option>
                        <option value="all">{t('全部')}</option>
                    </select>
                </label>
                {source === 'overseas' && (
                    <label>
                        {t('同一来源父级')}
                        <select
                            disabled={busy}
                            value={parent}
                            onChange={(e) => {
                                setParent(e.target.value);
                                setPage(1);
                                resetSelection();
                            }}
                        >
                            <option value="">{t('全部父级')}</option>
                            {Object.entries(data?.parents || {}).map(
                                ([k, n]) => (
                                    <option key={k} value={k}>
                                        {k} ({String(n)})
                                    </option>
                                ),
                            )}
                        </select>
                    </label>
                )}
            </div>
            {error && (
                <p className="error" role="alert">
                    {t(error)}
                </p>
            )}
            {notice && data?.pending > 0 && <p role="status">{notice}</p>}
            {!loading && data && data.pending === 0 && (
                <div className="review-callout">
                    {onAdvice ? (
                        <button
                            className="primary"
                            onClick={onAdvice}
                            disabled={busy}
                        >
                            {t('处理')}
                        </button>
                    ) : data.review_status === 'completed' ? (
                        <>
                            <strong>{t('没有需要发布的修改')}</strong>
                            <button onClick={close}>{t('关闭')}</button>
                        </>
                    ) : data.review_status === 'ready' ? (
                        <>
                            <strong>
                                {t('全部冲突已决定，正式数据尚未改变。')}
                            </strong>
                            <button
                                className="primary"
                                disabled={busy}
                                onClick={() => onPreview(`${source}:${scope}`)}
                            >
                                {t('预览并发布')}
                            </button>
                        </>
                    ) : (
                        <button
                            disabled={busy}
                            onClick={async () => {
                                setBusy(true);
                                setError('');
                                try {
                                    await api('/version/reviews/recheck', {
                                        source,
                                        key: scope,
                                    });
                                    await refresh();
                                    setRevision((v) => v + 1);
                                } catch (e: any) {
                                    setError(e.message);
                                } finally {
                                    setBusy(false);
                                }
                            }}
                        >
                            {t('重新核对')}
                        </button>
                    )}
                </div>
            )}
            {data?.records.length > 0 && (
                <div className="review-select">
                    <label>
                        <input
                            type="checkbox"
                            disabled={busy || loading || !data?.records.length}
                            checked={
                                Boolean(allHash) ||
                                Boolean(
                                    data?.records.length &&
                                    data.records.every((r: Row) =>
                                        selection.some((s) => s.key === r.key),
                                    ),
                                )
                            }
                            onChange={(e) => {
                                setAllHash('');
                                setSelection(
                                    e.target.checked ? data!.records : [],
                                );
                            }}
                        />
                        {t('选择当前页')}
                    </label>
                    {data?.total > data?.records.length && (
                        <button
                            disabled={busy || loading}
                            onClick={() => {
                                setAllHash(data!.selection_hash);
                                setSelection([]);
                            }}
                        >
                            {t('选择筛选结果全部 {0} 项', data.total)}
                        </button>
                    )}
                    {picked > 0 && (
                        <button disabled={busy} onClick={resetSelection}>
                            {t('取消选择')}
                        </button>
                    )}
                </div>
            )}
            {loading ? (
                <p role="status">{t('正在加载差异…')}</p>
            ) : (
                data?.records.map((r: Row) => {
                    const d = r.detail,
                        remote = d.remote || {};
                    const before = { ...d.local },
                        after = { ...remote };
                    if (d.parent_path) before.parent_id = d.parent_path;
                    if (remote.parent || d.remote_parent_path)
                        after.parent_id =
                            d.remote_parent_path ||
                            (remote.parent_is_country
                                ? scope
                                : `${remote.parent} · ${t('来源父级编号')}`);
                    if (source === 'mca') {
                        after.name_cn = remote.name;
                        after.code = remote.code;
                        if (d.source_names?.length) {
                            after.name_cn = d.source_names.join(' / ');
                            after.code = d.local?.code;
                        }
                    }
                    const name =
                        d.local?.name_cn ||
                        remote.name_cn ||
                        remote.name_en ||
                        remote.name_local ||
                        d.local?.name_local ||
                        d.local?.name_en ||
                        r.key;
                    return (
                        <article
                            className="review-conflict conflict-card"
                            key={r.key}
                        >
                            <div className="job-title">
                                <label>
                                    <input
                                        type="checkbox"
                                        aria-label={t('选择 {0}', name)}
                                        disabled={busy || Boolean(allHash)}
                                        checked={
                                            Boolean(allHash) ||
                                            selection.some(
                                                (s) => s.key === r.key,
                                            )
                                        }
                                        onChange={(e) =>
                                            setSelection((v) =>
                                                e.target.checked
                                                    ? [...v, r]
                                                    : v.filter(
                                                          (s) =>
                                                              s.key !== r.key,
                                                      ),
                                            )
                                        }
                                    />
                                    <strong>{name}</strong>
                                </label>
                                <span className="badge review">
                                    {t(kinds[r.kind] || r.kind)}
                                </span>
                                {r.action && (
                                    <span className="badge completed">
                                        {t(actions[r.action] || r.action)}
                                    </span>
                                )}
                            </div>
                            <div className="conflict-source">
                                <span className="muted">{t('来源接口')}</span>
                                <strong>
                                    {source === 'mca'
                                        ? t('民政部行政区划接口')
                                        : remote.source === 'osm'
                                          ? 'OpenStreetMap'
                                          : remote.source === 'geonames'
                                            ? 'GeoNames'
                                            : remote.source || t('未知')}
                                </strong>
                                {source === 'mca' ? (
                                    <code>
                                        dmfw.mca.gov.cn/9095/xzqh/getList
                                    </code>
                                ) : (
                                    <SourceLink sourceKey={r.key} />
                                )}
                            </div>
                            {r.url?.startsWith('https://') && (
                                <p className="advice-note">
                                    <strong>{t(r.conclusion)}</strong> ·{' '}
                                    {r.reason}{' '}
                                    <a
                                        href={r.url}
                                        target="_blank"
                                        rel="noreferrer"
                                    >
                                        {t('核实依据')}
                                    </a>
                                </p>
                            )}
                            {d.advice && (
                                <div className="advice-note">
                                    <strong>{t(d.advice.action)}</strong> ·{' '}
                                    {t(
                                        '可信度 {0} · 风险 {1}',
                                        t(d.advice.confidence),
                                        t(d.advice.risk),
                                    )}
                                    <p>{t(d.advice.reason)}</p>
                                </div>
                            )}
                            {d.advice?.reason !== d.description && (
                                <p className="conflict-reason">
                                    {t(d.description)}
                                </p>
                            )}
                            {d.local_path && (
                                <p className="muted">{d.local_path}</p>
                            )}
                            <div className="conflict-comparison">
                                <h3>{t('前后数据')}</h3>
                                {(!d.remote ||
                                    remote.deleted ||
                                    [
                                        'missing',
                                        'deleted',
                                        'remote_missing',
                                    ].includes(r.kind)) &&
                                !d.source_names?.length ? (
                                    <div className="conflict-missing">
                                        <div>
                                            <span className="muted">
                                                {t('当前数据')}
                                            </span>
                                            <strong>{name}</strong>
                                            <code>{d.local?.code}</code>
                                        </div>
                                        <div>
                                            <span className="muted">
                                                {t('来源数据')}
                                            </span>
                                            <strong>{t('来源未找到')}</strong>
                                        </div>
                                    </div>
                                ) : (
                                    <FieldDiff
                                        before={before}
                                        after={after}
                                        partial
                                        afterLabel="来源数据"
                                    />
                                )}
                                {d.remote_candidates?.map((candidate: Row) => (
                                    <div key={candidate.code}>
                                        <p className="muted">
                                            {t('候选来源数据')} ·{' '}
                                            {candidate.code}
                                        </p>
                                        <FieldDiff
                                            before={before}
                                            after={{
                                                name_cn: candidate.name,
                                                code: candidate.code,
                                            }}
                                            partial
                                            afterLabel="来源数据"
                                        />
                                    </div>
                                ))}
                            </div>
                            <div className="conflict-resolution">
                                <h3>{t('处理方式')}</h3>
                                {d.subtree_nodes > 1 && (
                                    <p className="muted">
                                        {t(
                                            '删除将影响 {0} 个节点（含后代 {1} 个）',
                                            d.subtree_nodes,
                                            d.descendant_nodes,
                                        )}
                                    </p>
                                )}
                                <div className="tools">
                                    <button
                                        disabled={busy}
                                        onClick={() => decide('keep_local', r)}
                                    >
                                        {t(
                                            d.local
                                                ? '保留当前数据'
                                                : '本次不导入',
                                        )}
                                    </button>
                                    {r.kind === 'local_changed' && (
                                        <button
                                            disabled={busy}
                                            onClick={() =>
                                                decide('use_remote', r)
                                            }
                                        >
                                            {t('采用来源数据')}
                                        </button>
                                    )}
                                    {(d.can_delete ||
                                        (source === 'mca' &&
                                            r.kind !== 'ambiguous_source')) && (
                                        <button
                                            className="danger"
                                            disabled={busy}
                                            onClick={() =>
                                                decide('delete_local', r)
                                            }
                                        >
                                            {t('确认删除')}
                                        </button>
                                    )}
                                    {d.candidate_nodes?.map((c: Row) => (
                                        <button
                                            disabled={busy}
                                            key={c.id}
                                            onClick={() =>
                                                decide('link', r, {
                                                    target_id: c.id,
                                                })
                                            }
                                        >
                                            {t(
                                                '关联到 {0}',
                                                c.path ||
                                                    c.name_cn ||
                                                    c.code ||
                                                    c.id,
                                            )}
                                        </button>
                                    ))}
                                    {d.remote_candidates?.map((c: Row) => (
                                        <button
                                            disabled={busy}
                                            key={c.code}
                                            onClick={() =>
                                                decide('replace_code', r, {
                                                    target_code: c.code,
                                                })
                                            }
                                        >
                                            {t('采用新代码')} {c.name} ·{' '}
                                            {c.code}
                                        </button>
                                    ))}
                                    {source === 'overseas' &&
                                        ['parent', 'mapping'].includes(
                                            r.kind,
                                        ) &&
                                        remote.parent && (
                                            <button
                                                disabled={busy}
                                                onClick={() => {
                                                    setMapping(r);
                                                    setCandidates([]);
                                                    setTarget('');
                                                    setKeyword('');
                                                }}
                                            >
                                                {t('修正父级映射')}
                                            </button>
                                        )}
                                    {r.action && (
                                        <button
                                            disabled={busy}
                                            onClick={() => decide('reset', r)}
                                        >
                                            {t('撤销决定')}
                                        </button>
                                    )}
                                </div>
                            </div>
                        </article>
                    );
                })
            )}
            {!loading && data && data.pending > 0 && !data.records.length && (
                <p className="empty">{t('当前筛选下没有项目。')}</p>
            )}
            {data?.pages > 1 && (
                <div className="pagination">
                    <button
                        disabled={busy || loading || page <= 1}
                        onClick={() => setPage((v) => v - 1)}
                    >
                        {t('上一页')}
                    </button>
                    <span>
                        {page} / {data?.pages || 1}
                    </span>
                    <button
                        disabled={busy || loading || page >= (data?.pages || 1)}
                        onClick={() => setPage((v) => v + 1)}
                    >
                        {t('下一页')}
                    </button>
                </div>
            )}
            {picked > 0 && (
                <div
                    className="review-batch"
                    role="region"
                    aria-label={t('批量处理')}
                >
                    <strong>{t('已选择 {0} 项', picked)}</strong>
                    <button
                        disabled={busy || loading}
                        onClick={() => decide('keep_local')}
                    >
                        {t('批量保留 / 不导入')}
                    </button>
                    <button
                        disabled={busy || loading || !supportsRemote}
                        onClick={() => decide('use_remote')}
                    >
                        {t('批量采用来源')}
                    </button>
                    <button
                        className="danger"
                        disabled={busy || loading || !canDelete}
                        onClick={() => decide('delete_local')}
                    >
                        {t('批量删除')}
                    </button>
                    <button
                        disabled={busy || loading || state !== 'resolved'}
                        onClick={() => decide('reset')}
                    >
                        {t('批量撤销决定')}
                    </button>
                </div>
            )}
            {mapping && (
                <Modal
                    busy={busy}
                    close={() => setMapping(null)}
                    label="parent-map-title"
                >
                    <h2 id="parent-map-title">{t('修正父级映射')}</h2>
                    <p>{mapping.detail.remote.parent}</p>
                    {error && (
                        <p className="error" role="alert">
                            {t(error)}
                        </p>
                    )}
                    <p>
                        {t(
                            '选择该来源父级对应的本地地区。保存后会重新核对使用此父级的项目，不会直接发布。',
                        )}
                    </p>
                    <label>
                        {t('地区名称或代码')}
                        <input
                            value={keyword}
                            onChange={(e) => setKeyword(e.target.value)}
                        />
                    </label>
                    <button
                        disabled={busy}
                        onClick={async () => {
                            setBusy(true);
                            try {
                                setCandidates(
                                    await api(
                                        `/version/reviews/parents?country=${scope}&keyword=${encodeURIComponent(keyword)}`,
                                    ),
                                );
                            } catch (e: any) {
                                setError(e.message);
                            } finally {
                                setBusy(false);
                            }
                        }}
                    >
                        {t('搜索')}
                    </button>
                    <label>
                        {t('选择对应父级')}
                        <select
                            value={target}
                            onChange={(e) => setTarget(e.target.value)}
                        >
                            <option value="">{t('请选择')}</option>
                            {candidates.map((c) => (
                                <option key={c.id} value={c.id}>
                                    {c.path} · {c.code}
                                </option>
                            ))}
                        </select>
                    </label>
                    <div className="tools">
                        <button
                            disabled={busy}
                            onClick={() => setMapping(null)}
                        >
                            {t('取消')}
                        </button>
                        <button
                            className="primary"
                            disabled={busy || !target}
                            onClick={async () => {
                                setBusy(true);
                                try {
                                    await api('/version/reviews/map-parent', {
                                        country: scope,
                                        source_key: mapping.key,
                                        fingerprint: mapping.fingerprint,
                                        target_id: Number(target),
                                    });
                                    setMapping(null);
                                    resetSelection();
                                    setRevision((v) => v + 1);
                                    await refresh();
                                } catch (e: any) {
                                    setError(e.message);
                                } finally {
                                    setBusy(false);
                                }
                            }}
                        >
                            {t('保存映射并重新核对')}
                        </button>
                    </div>
                </Modal>
            )}
        </Modal>
    );
}

export function ReviewPreview({
    onFinish,
    id,
    api,
    close,
    refresh,
}: {
    onFinish: (message: string) => void;
    id: string;
    api: API;
    close: () => void;
    refresh: () => Promise<void>;
}) {
    const { t } = useI18n();
    const [data, setData] = useState<Row | null>(null),
        [page, setPage] = useState(1),
        [busy, setBusy] = useState(false),
        [loading, setLoading] = useState(true),
        [error, setError] = useState(''),
        [revision, setRevision] = useState(0);
    useEffect(() => {
        let active = true;
        setLoading(true);
        void api(
            `/version/reviews/detail?id=${encodeURIComponent(id)}&page=${page}`,
        )
            .then((r) => {
                if (active) setData(r);
            })
            .catch((e) => {
                if (active) setError(e.message);
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
        };
    }, [id, api, page, revision]);
    async function submit(discard = false) {
        setBusy(true);
        setError('');
        try {
            const result = await api(
                discard
                    ? '/version/reviews/discard'
                    : '/version/reviews/publish',
                { id, fingerprint: data!.fingerprint },
            );
            await refresh();
            if (result?.status === 'conflicts') {
                setError(t('出现新的差异，请返回待处理列表核对。'));
                setRevision((v) => v + 1);
                return;
            }
            if (
                result?.status === 'ready' ||
                (result?.needs_review && result.status !== 'completed')
            ) {
                setError(t('正式数据或来源已变化，已更新预览，请重新确认。'));
                setRevision((v) => v + 1);
                return;
            }
            if (!discard && result?.status !== 'completed') {
                setError(t('任务仍在处理，请稍后刷新。'));
                return;
            }
            onFinish(
                discard
                    ? '已放弃这批修改'
                    : result.version == null
                      ? '没有需要发布的修改'
                      : '已发布，正式数据已更新',
            );
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    return (
        <Modal
            wide
            className="review-workspace"
            busy={busy}
            close={close}
            label="review-preview-title"
        >
            <div className="panel-title">
                <h2 id="review-preview-title">
                    {data?.title || t('发布预览')}
                </h2>
                <button disabled={busy} onClick={close}>
                    {t('关闭')}
                </button>
            </div>
            {data?.source === 'mca' && data.summary.merged_duplicates > 0 && (
                <div className="advice-note">
                    {t(
                        '合并 {0} 个空白重复项 · 调整 {1} 个编号 · 保留原有下级',
                        data.summary.merged_duplicates,
                        data.summary.recoded,
                    )}
                </div>
            )}
            {data?.summary?.selection && (
                <strong>{t('仅发布已采纳的项目，其余保留待处理')}</strong>
            )}
            <p className="review-explainer">
                {data?.status === 'completed'
                    ? t('本批次已完成，没有需要再次发布的修改。')
                    : data?.status === 'stale'
                      ? t('预览已失效，请返回处理差异或重新核对。')
                      : t('确认发布后，以下修改将立即生效。')}
            </p>
            {error && (
                <p className="error" role="alert">
                    {t(error)}
                </p>
            )}
            {data && (
                <div className="review-counts">
                    <span>{t('新增 {0} 项', data.summary.added)}</span>
                    <span>{t('修改 {0} 项', data.summary.changed)}</span>
                    <span>{t('删除 {0} 项', data.summary.removed)}</span>
                </div>
            )}
            {loading ? (
                <p role="status">{t('正在加载差异…')}</p>
            ) : (
                data?.records.map((r: Row) => (
                    <article className="review-conflict" key={r.id}>
                        <strong>
                            {r.name || r.id} ·{' '}
                            {t(
                                r.deleted
                                    ? '删除'
                                    : r.created
                                      ? '新增'
                                      : '修改',
                            )}
                        </strong>
                        <FieldDiff before={r.before} after={r.after} />
                    </article>
                ))
            )}
            {data?.pages > 1 && (
                <div className="pagination">
                    <button
                        disabled={busy || loading || page <= 1}
                        onClick={() => setPage((v) => v - 1)}
                    >
                        {t('上一页')}
                    </button>
                    <span>
                        {page} / {data?.pages || 1}
                    </span>
                    <button
                        disabled={busy || loading || page >= (data?.pages || 1)}
                        onClick={() => setPage((v) => v + 1)}
                    >
                        {t('下一页')}
                    </button>
                </div>
            )}
            <div className="review-batch preview-actions">
                {data?.source === 'overseas' &&
                    data?.summary?.selection &&
                    data.status === 'ready' && (
                        <button
                            disabled={busy || loading}
                            onClick={async () => {
                                setBusy(true);
                                setError('');
                                try {
                                    await api('/version/overseas/reset', {
                                        country: id.split(':')[1],
                                    });
                                    await refresh();
                                    close();
                                } catch (e: any) {
                                    setError(e.message);
                                } finally {
                                    setBusy(false);
                                }
                            }}
                        >
                            {t('撤回采纳')}
                        </button>
                    )}
                {data &&
                    data.source !== 'manual' &&
                    data.status !== 'completed' && (
                        <button
                            disabled={busy || loading}
                            onClick={async () => {
                                setBusy(true);
                                setError('');
                                try {
                                    await api('/version/reviews/recheck', {
                                        source: data.source,
                                        key: id.split(':')[1],
                                    });
                                    await refresh();
                                    setRevision((v) => v + 1);
                                } catch (e: any) {
                                    setError(e.message);
                                } finally {
                                    setBusy(false);
                                }
                            }}
                        >
                            {t('重新核对')}
                        </button>
                    )}
                {data?.source === 'manual' && (
                    <button
                        className="danger"
                        disabled={busy || loading}
                        onClick={() => {
                            if (confirm(t('放弃这批尚未生效的手动修改？')))
                                void submit(true);
                        }}
                    >
                        {t('放弃这批修改')}
                    </button>
                )}
                <button
                    className="primary"
                    disabled={busy || loading || data?.status !== 'ready'}
                    onClick={() => submit()}
                >
                    {busy ? t('处理中…') : t('确认并发布')}
                </button>
            </div>
        </Modal>
    );
}
