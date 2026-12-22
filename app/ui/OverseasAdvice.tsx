'use client';
import { useEffect, useState } from 'react';
import { useI18n } from './I18n';
import { countryName } from './locale';
import Modal from './Modal';
import { FieldDiff, SourceLink } from './ReviewWorkspace';

type Row = Record<string, any>;
const categories = [
    ['update', '更新信息'],
    ['add', '新增地区'],
    ['attention', '单独确认'],
    ['dependent', '联动下级'],
];
export default function OverseasAdvice({
    job,
    api,
    refresh,
    close,
    conflicts,
    preview,
}: {
    job: Row;
    api: (path: string, body?: unknown) => Promise<any>;
    refresh: () => Promise<void>;
    close: () => void;
    conflicts: () => void;
    preview: () => void;
}) {
    const { locale, t } = useI18n();
    const code = job.country_code;
    const summary = job.summary || {};
    const groups = summary.groups || {};
    const [category, setCategory] = useState(() =>
        Number(job.verified) > 0 && groups.attention
            ? 'attention'
            : categories.find(([id]) => groups[id])?.[0] || '',
    );
    const [picks, setPicks] = useState<Row[]>([]);
    const [retire, setRetire] = useState<Row[]>([]);
    const approved = summary.selection
        ? [summary.selection, ...(summary.selection.additional || [])]
        : [];
    const match = (item: Row, key?: string) =>
        item.category === category && (!item.key || item.key === key);
    const toggle = (item: Row) =>
        setPicks((old) =>
            old.some((x) => x.hash === item.hash)
                ? old.filter((x) => x.hash !== item.hash)
                : [...old, item],
        );
    const [page, setPage] = useState(1);
    const [data, setData] = useState<Row | null>(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const hash = groups[category]?.hash;
    useEffect(() => {
        if (!hash) return;
        let active = true;
        setData(null);
        setError('');
        void api(
            `/version/overseas/proposals?country=${code}&category=${category}&page=${page}`,
        )
            .then((result) => {
                if (active) setData(result);
            })
            .catch((e) => {
                if (active) setError(e.message);
            });
        return () => {
            active = false;
        };
    }, [api, code, category, page, hash]);
    const [notice, setNotice] = useState('');
    async function handleDecision(keep: boolean, row?: Row, combined = false) {
        if (
            keep &&
            !row &&
            !confirm(
                t(
                    '保持当前数据？本组 {0} 项将从待处理列表移除。',
                    groups[category].count,
                ),
            )
        )
            return;
        setNotice('');
        setBusy(true);
        setError('');
        try {
            const result = await api(
                keep ? '/version/overseas/keep' : '/version/overseas/adopt',
                {
                    country: code,
                    ...(combined
                        ? { ...picks[0], additional: picks.slice(1), retire }
                        : {
                              category,
                              key: row?.source_key,
                              hash: row?.fingerprint || hash,
                          }),
                },
            );
            await refresh();
            if (keep) {
                const remaining = result.groups || {};
                const next = remaining[category]
                    ? category
                    : categories.find(([id]) => remaining[id])?.[0];
                if (!next) {
                    close();
                    return;
                }
                setPage(
                    next === category
                        ? Math.min(page, Math.ceil(remaining[next].count / 50))
                        : 1,
                );
                setCategory(next);
                setNotice(t('已保持当前数据'));
                return;
            }
            if (result.status === 'ready') preview();
            else close();
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    return (
        <Modal
            wide
            busy={busy}
            close={close}
            label="advice-title"
            className="review-workspace"
        >
            <div className="panel-title">
                <div>
                    <h2 id="advice-title">
                        {countryName(locale, job) || code} · {t('处理')}
                    </h2>
                    <p className="muted">
                        GeoNames {summary.sources?.geonames || '—'}
                        {summary.sources?.osm &&
                            ' · OSM ' +
                                new Date(
                                    summary.sources.osm,
                                ).toLocaleDateString(locale)}
                    </p>
                </div>
                <button disabled={busy} onClick={close}>
                    {t('关闭')}
                </button>
            </div>
            {summary.quality && (
                <p className="error">
                    {t(summary.quality)} · {t('来源异常，请逐项确认')}
                </p>
            )}
            {summary.unavailable && (
                <p className="error">{t(summary.unavailable)}</p>
            )}
            {Number(job.conflicts) > 0 && (
                <div className="review-callout">
                    <strong>
                        {t(
                            '需关注 {0} · 暂缓 {1} · 不收录 {2}',
                            summary.advice?.attention || 0,
                            summary.advice?.defer || 0,
                            summary.advice?.exclude || 0,
                        )}
                    </strong>
                    <button disabled={busy} onClick={conflicts}>
                        {t('核对差异')}
                    </button>
                </div>
            )}
            <div className="queue-filters advice-filters">
                {categories
                    .filter(([id]) => groups[id])
                    .map(([id, label]) => (
                        <button
                            key={id}
                            disabled={busy}
                            aria-pressed={category === id}
                            onClick={() => {
                                setCategory(id);
                                setPage(1);
                            }}
                        >
                            {t(label)} {groups[id].count}
                        </button>
                    ))}
            </div>
            {notice && <p role="status">{notice}</p>}
            {error && (
                <p role="alert" className="error">
                    {t(error)}
                </p>
            )}
            {hash && !data && !error && (
                <p role="status">{t('正在加载差异…')}</p>
            )}
            {data &&
                !summary.quality &&
                category !== 'attention' &&
                !approved.some((item) => match(item)) && (
                    <label className="pick-line">
                        <input
                            type="checkbox"
                            disabled={busy}
                            checked={picks.some((x) => x.hash === hash)}
                            onChange={() => toggle({ category, hash })}
                        />
                        {t('选择本组全部 {0} 项', groups[category]?.count)}
                    </label>
                )}
            {data?.former?.length > 0 && picks.length > 0 && (
                <details className="advice-note">
                    <summary>{t('同步撤销原区划')}</summary>
                    <p>
                        {t(
                            '仅勾选已确认撤销的地区。下级未迁完时自动阻止发布。',
                        )}
                    </p>
                    {data.former.map((old: Row) => (
                        <label key={old.key} className="pick-line">
                            <input
                                type="checkbox"
                                disabled={busy}
                                checked={retire.some((x) => x.key === old.key)}
                                onChange={(e) =>
                                    setRetire(
                                        e.target.checked
                                            ? [...retire, old]
                                            : retire.filter(
                                                  (x) => x.key !== old.key,
                                              ),
                                    )
                                }
                            />
                            {old.name} · {old.key}
                        </label>
                    ))}
                </details>
            )}
            {data?.records.map((row: Row) => {
                const d = row.detail;
                return (
                    <article className="review-conflict" key={row.source_key}>
                        <div className="job-title">
                            {approved.some((item) =>
                                match(item, row.source_key),
                            ) ? (
                                <span className="badge completed">
                                    {t('待发布')}
                                </span>
                            ) : (
                                <input
                                    type="checkbox"
                                    aria-label={t('选择 {0}', d.name)}
                                    disabled={
                                        busy || picks.some((x) => match(x))
                                    }
                                    checked={picks.some((x) =>
                                        match(x, row.source_key),
                                    )}
                                    onChange={() =>
                                        toggle({
                                            category,
                                            key: row.source_key,
                                            hash: row.fingerprint,
                                        })
                                    }
                                />
                            )}
                            <strong>{d.name}</strong>
                            <span className="badge review">{t(d.action)}</span>
                            <span>
                                {t(
                                    '可信度 {0} · 风险 {1}',
                                    t(
                                        row.conclusion === '建议采纳'
                                            ? '高'
                                            : d.confidence,
                                    ),
                                    t(d.risk),
                                )}
                            </span>
                        </div>
                        {row.url?.startsWith('https://') && (
                            <p className="advice-note">
                                <strong>{t(row.conclusion)}</strong> ·{' '}
                                {row.reason}{' '}
                                <a
                                    href={row.url}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    {t('核实依据')}
                                </a>
                            </p>
                        )}
                        <p>
                            {t(d.reason)}{' '}
                            {d.distanceKm && t('约 {0} 公里', d.distanceKm)}
                        </p>
                        <p className="muted">
                            {d.sources.map((r: Row) => (
                                <span key={r.key}>
                                    <SourceLink sourceKey={r.key} />{' '}
                                    {r.version}{' '}
                                </span>
                            ))}
                        </p>
                        <FieldDiff before={d.before} after={d.after} />
                        {!picks.length &&
                            !approved.some((item) =>
                                match(item, row.source_key),
                            ) &&
                            category !== 'dependent' && (
                                <div className="tools">
                                    <button
                                        disabled={
                                            busy || job.status === 'ready'
                                        }
                                        onClick={() =>
                                            handleDecision(true, row)
                                        }
                                    >
                                        {t('保持当前')}
                                    </button>
                                    <button
                                        className="primary"
                                        disabled={busy}
                                        onClick={() =>
                                            handleDecision(false, row)
                                        }
                                    >
                                        {t('采纳并预览')}
                                    </button>
                                </div>
                            )}
                    </article>
                );
            })}
            {data && (page > 1 || data.more) && (
                <div className="pagination">
                    <button
                        disabled={busy || page === 1}
                        onClick={() => setPage(page - 1)}
                    >
                        {t('上一页')}
                    </button>
                    {page}
                    <button
                        disabled={busy || !data.more}
                        onClick={() => setPage(page + 1)}
                    >
                        {t('下一页')}
                    </button>
                </div>
            )}
            {picks.length > 0 && (
                <div className="review-batch preview-actions">
                    <button
                        disabled={busy}
                        onClick={() => {
                            setPicks([]);
                            setRetire([]);
                        }}
                    >
                        {t('取消选择')}
                    </button>
                    <button
                        disabled={busy}
                        className="primary"
                        onClick={() => handleDecision(false, undefined, true)}
                    >
                        {t('合并预览')} · {picks.length}
                    </button>
                </div>
            )}
            {!picks.length &&
                !approved.some((item) => match(item)) &&
                data &&
                hash &&
                !summary.quality &&
                ['update', 'add'].includes(category) && (
                    <div className="review-batch preview-actions">
                        <button
                            disabled={busy || job.status === 'ready'}
                            onClick={() => handleDecision(true)}
                        >
                            {t('本组保持当前')}
                        </button>
                        <button
                            className="primary"
                            disabled={busy}
                            onClick={() => handleDecision(false)}
                        >
                            {busy
                                ? t('处理中…')
                                : t(
                                      '采纳本组 {0} 项并预览',
                                      groups[category].count,
                                  )}
                        </button>
                    </div>
                )}
        </Modal>
    );
}
