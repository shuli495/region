'use client';
import { useEffect, useState } from 'react';
import { useI18n } from './I18n';
import Icon from './Icon';
type Row = Record<string, any>;
type Props = {
    edition: Row;
    empty: boolean;
    manage: boolean;
    api: (path: string, body?: unknown) => Promise<any>;
    refresh: () => Promise<void>;
    open: () => void;
};
const labels: Record<string, string> = {
    parent_id: '父级',
    code: '行政代码',
    name_cn: '中文名称',
    name_en: '英文名称',
    name_local: '本地名称',
    name_pinyin: '拼音',
    name_jianpin: '简拼',
    lat: '纬度',
    lng: '经度',
    level_type: '行政层级',
    record: '地区新增或撤销',
    identity: '新增地区身份',
    children: '下级仍有依赖',
    region_code: '地区代码',
    phone_code: '电话区号',
    utc: 'UTC 偏移',
    detail: '地区详情',
    geo_names_id: 'GeoNames 编号',
    osm_id: 'OSM 编号',
    zone: '时区',
    capital: '首府',
};
function value(v: any, missing: string) {
    if (v == null) return missing;
    if (typeof v === 'object')
        return [v.code, v.name_cn, v.name_local, v.name_en]
            .filter(Boolean)
            .join(' · ');
    return String(v);
}
export default function EditionPanel({
    edition,
    empty,
    manage,
    api,
    refresh,
    open,
}: Props) {
    const { t, locale } = useI18n();
    const {
        job,
        installed,
        latest,
        records = [],
        releases = [],
    } = edition || {};
    const [busy, setBusy] = useState(false),
        [error, setError] = useState(''),
        [page, setPage] = useState(1),
        [revision, setRevision] = useState(0),
        [conflicts, setConflicts] = useState<Row | null>(null);
    const running = job?.status === 'running';
    const preview =
        job?.status === 'preview' && job.plan?.version === latest?.version;
    const pending = latest && (!installed || installed < latest.version);
    const totals = job?.plan?.totals;
    const summarize = (r: Row) =>
        t('新增 {0} · 修改 {1} · 删除 {2}', r.added, r.changed, r.removed);
    const showConflicts = preview && job.plan.conflicts > 0;
    useEffect(() => {
        setPage(1);
        setConflicts(null);
    }, [job?.token]);
    useEffect(() => {
        if (!showConflicts) return;
        let active = true;
        void api(
            '/version/editions/conflicts?token=' + job.token + '&page=' + page,
        )
            .then((r) => {
                if (active) setConflicts(r);
            })
            .catch((e) => {
                if (active) setError(e.message);
            });
        return () => {
            active = false;
        };
    }, [showConflicts, job?.token, page, api, revision]);
    async function start(action: string, id?: number) {
        setBusy(true);
        setError('');
        try {
            await api('/version/editions', {
                action,
                id,
                token: job?.token,
                version: latest?.version,
            });
            await refresh();
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    async function decide(choice: string, row?: Row) {
        const custom =
            choice === 'custom'
                ? prompt(t('填写自定义值'), row?.item.local ?? '')
                : undefined;
        if (custom === null) return;
        setBusy(true);
        setError('');
        try {
            await api('/version/editions/decide', {
                token: job.token,
                choice,
                id: row?.id,
                all: !row,
                value: custom,
            });
            setRevision((n) => n + 1);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    const locked = running || busy;
    const sameDay = latest?.version === edition?.today;
    const canGenerate =
        !edition.warning && !empty && !locked && !pending && !sameDay;

    return (
        <div className="edition-panel">
            <section className="panel">
                <div className="panel-title">
                    <h2>
                        {!latest
                            ? t('暂无发行包')
                            : empty
                              ? t('初始化数据')
                              : pending
                                ? t('发现可用数据包')
                                : t('数据包已是最新')}
                    </h2>
                    <button className="text" onClick={open}>
                        {manage ? t('数据同步') : t('管理数据包')}{' '}
                        <Icon name="arrow" />
                    </button>
                </div>
                <div className="edition-info">
                    <div>
                        <small>{t('已应用数据包')}</small>
                        <strong>{installed || '—'}</strong>
                    </div>
                    <div>
                        <small>{t('最新数据包')}</small>
                        <strong>{latest?.version || '—'}</strong>
                    </div>
                    <div>
                        <small>{t('发行地区数')}</small>
                        <strong>
                            {latest?.count?.toLocaleString(locale) || '—'}
                        </strong>
                    </div>
                </div>
                {running ? (
                    <div className="job" role="status">
                        {t(job.step)} · {job.progress}%
                        <progress max={100} value={job.progress} />
                    </div>
                ) : (
                    <div className="job tools">
                        {empty ? (
                            <button
                                className="primary"
                                disabled={locked || !latest}
                                onClick={() => start('init')}
                            >
                                {t('初始化数据')}
                            </button>
                        ) : pending ? (
                            <button
                                className={preview ? '' : 'primary'}
                                disabled={locked}
                                onClick={() => start('analyze')}
                            >
                                {preview ? t('重新分析') : t('分析更新')}
                            </button>
                        ) : (
                            <button
                                disabled={locked}
                                onClick={() => void refresh()}
                            >
                                <Icon name="refresh" /> {t('检查更新')}
                            </button>
                        )}
                        {pending && !empty && !installed && (
                            <span>{t('先匹配本地基准，再生成更新预览。')}</span>
                        )}
                        {job?.status === 'completed' &&
                            job.plan?.version === installed && (
                                <span className="notice">
                                    {t('已完成')} · {installed}
                                </span>
                            )}
                    </div>
                )}
            </section>
            {(error || edition.warning || job?.last_error) && (
                <div className="error banner" role="alert">
                    {t(error || edition.warning || job.last_error)}
                </div>
            )}
            {preview && totals && (
                <section className="panel">
                    <div className="panel-title">
                        <h2>
                            {job.plan.from} → {job.plan.version}
                        </h2>
                        <strong>{summarize(totals)}</strong>
                    </div>
                    <div className="job">
                        {t(
                            '按当前值预估保留 {0} 项 · 已一致 {1} 项',
                            totals.kept,
                            totals.same,
                        )}
                    </div>
                    {showConflicts && (
                        <>
                            <div className="panel-toolbar">
                                <strong>
                                    {t(
                                        '待确认 {0} / {1}',
                                        conflicts?.pending ??
                                            job.plan.conflicts,
                                        job.plan.conflicts,
                                    )}
                                </strong>
                                <div className="tools">
                                    <button
                                        disabled={locked}
                                        onClick={() => decide('local')}
                                    >
                                        {t('普通字段全部保持当前')}
                                    </button>
                                    <button
                                        disabled={locked}
                                        onClick={() => decide('remote')}
                                    >
                                        {t('普通字段全部采用数据包')}
                                    </button>
                                </div>
                            </div>
                            {conflicts?.rows.map((row: Row) => {
                                const item = row.item;
                                return (
                                    <article className="job" key={row.id}>
                                        <div className="job-title">
                                            <strong>
                                                {item.name} ·{' '}
                                                {t(
                                                    labels[item.field] ||
                                                        item.field,
                                                )}
                                            </strong>
                                            {row.risk === 1 && (
                                                <span className="badge review">
                                                    {t('单独确认')}
                                                </span>
                                            )}
                                        </div>
                                        <div className="edition-values">
                                            {[
                                                ['base', '上次发行'],
                                                ['local', '当前数据'],
                                                ['remote', '数据包'],
                                            ].map(([k, title]) => (
                                                <div key={k}>
                                                    <small>{t(title)}</small>
                                                    {value(
                                                        item[k],
                                                        t('不存在'),
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                        <div className="tools">
                                            {[
                                                ['local', '保持当前'],
                                                ['remote', '采用数据包'],
                                                ...([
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
                                                ].includes(item.field)
                                                    ? [['custom', '自定义']]
                                                    : []),
                                            ].map(([choice, title]) => (
                                                <button
                                                    key={choice}
                                                    aria-pressed={
                                                        choice ===
                                                        row.decision?.choice
                                                    }
                                                    disabled={
                                                        locked ||
                                                        (item.field ===
                                                            'children' &&
                                                            item[choice] ==
                                                                null)
                                                    }
                                                    onClick={() =>
                                                        decide(choice, row)
                                                    }
                                                >
                                                    {t(title)}{' '}
                                                    {choice === 'custom' &&
                                                        row.decision?.value}
                                                </button>
                                            ))}
                                        </div>
                                    </article>
                                );
                            })}
                            {conflicts?.total > 50 && (
                                <div className="panel-footer">
                                    <button
                                        disabled={page === 1}
                                        onClick={() => setPage(page - 1)}
                                    >
                                        {t('上一页')}
                                    </button>
                                    {page} / {Math.ceil(conflicts.total / 50)}
                                    <button
                                        disabled={page * 50 >= conflicts.total}
                                        onClick={() => setPage(page + 1)}
                                    >
                                        {t('下一页')}
                                    </button>
                                </div>
                            )}
                        </>
                    )}
                    <div className="panel-footer">
                        <span>{t('更新后直接生效，可在数据包中回退。')}</span>
                        <button
                            className="primary"
                            disabled={
                                locked ||
                                !!(
                                    showConflicts &&
                                    (!conflicts || conflicts.pending)
                                )
                            }
                            onClick={() => {
                                if (
                                    confirm(
                                        t(
                                            '确认更新到 {0}？',
                                            String(latest.version),
                                        ),
                                    )
                                )
                                    void start('apply');
                            }}
                        >
                            {t('确认更新')}
                        </button>
                    </div>
                </section>
            )}
            {manage && (
                <>
                    <section className="panel">
                        <div className="panel-title">
                            <h2>{t('生成发行包')}</h2>
                            <span>{edition?.today}</span>
                        </div>
                        <div className="job tools">
                            <button
                                className="primary"
                                disabled={!canGenerate}
                                onClick={() =>
                                    start(latest ? 'update' : 'base')
                                }
                            >
                                {latest
                                    ? t('生成增量并刷新全量包')
                                    : t('生成全量包')}
                            </button>
                            {sameDay && <span>{t('今天的发行包已生成')}</span>}
                        </div>
                        {latest && (
                            <div className="job">
                                <div className="job-title">
                                    <strong>{latest.version}</strong>
                                    <span>{t('全量包')}</span>
                                    <span>
                                        {(latest.full.bytes / 1048576).toFixed(
                                            1,
                                        )}{' '}
                                        MB
                                    </span>
                                    <span>
                                        {t('发行地区数')}{' '}
                                        {latest.count.toLocaleString(locale)}
                                    </span>
                                </div>
                                <small>
                                    data/full/ ·{' '}
                                    {t('{0} 个分片', latest.full.parts.length)}
                                </small>
                            </div>
                        )}
                        {releases
                            .filter((r: Row) => r.kind === 'update')
                            .reverse()
                            .map((r: Row) => (
                                <div key={r.version} className="job">
                                    <div className="job-title">
                                        <strong>{r.version}</strong>
                                        <span>
                                            {t(
                                                r.kind === 'base'
                                                    ? '基础包'
                                                    : '更新包',
                                            )}
                                        </span>
                                        <span>
                                            {(r.bytes / 1048576).toFixed(1)} MB
                                        </span>
                                        <span>{summarize(r)}</span>
                                    </div>
                                    <small>data/patches/{r.file}</small>
                                </div>
                            ))}
                    </section>
                    <section className="panel">
                        <div className="panel-title">
                            <h2>{t('本地应用记录')}</h2>
                        </div>
                        {records.map((r: Row) => (
                            <div key={r.id} className="job job-title">
                                <strong>
                                    {r.previous_version
                                        ? r.previous_version + ' → '
                                        : ''}
                                    {r.version}
                                </strong>
                                <span>
                                    {new Date(r.created_at).toLocaleString(
                                        locale,
                                    )}
                                </span>
                                {r.status === 'rolled_back' && (
                                    <span>{t('已回退')}</span>
                                )}
                                {r.previous_version &&
                                    ((r.status === 'applied' &&
                                        r.version === installed) ||
                                        (r.status === 'rolled_back' &&
                                            r.previous_version === installed &&
                                            r.id ===
                                                records.find(
                                                    (entry: Row) =>
                                                        entry.status ===
                                                            'rolled_back' &&
                                                        entry.previous_version ===
                                                            installed,
                                                )?.id)) && (
                                        <button
                                            disabled={locked}
                                            onClick={() => {
                                                if (
                                                    confirm(
                                                        t(
                                                            '确认整体回放数据包？',
                                                        ),
                                                    )
                                                )
                                                    void start(
                                                        r.status === 'applied'
                                                            ? 'rollback'
                                                            : 'replay',
                                                        r.id,
                                                    );
                                            }}
                                        >
                                            {t(
                                                r.status === 'applied'
                                                    ? '回退版本'
                                                    : '重新应用',
                                            )}
                                        </button>
                                    )}
                            </div>
                        ))}
                    </section>
                </>
            )}
        </div>
    );
}
