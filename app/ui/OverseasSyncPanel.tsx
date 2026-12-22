'use client';

import { useEffect, useState } from 'react';
import Icon from './Icon';
import { useI18n } from './I18n';
import { countryName } from './locale';
import SyncStatus, { syncState, syncLabels, syncOrder } from './SyncStatus';

type Row = Record<string, any>;
export default function OverseasSyncPanel({
    data,
    nextSync,
    preview: setPreview,
    resolve: setCountry,
    history,
    openSchedule,
    api,
    refresh,
}: {
    data?: Row;
    nextSync: string;
    preview: (id: string) => void;
    resolve: (code: string) => void;
    history: () => void;
    openSchedule: () => void;
    api: (url: string, body?: unknown) => Promise<any>;
    refresh: () => Promise<void>;
}) {
    const { t, locale } = useI18n();
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');

    const [query, setQuery] = useState('');
    const [statusFilter, setStatusFilter] = useState('');
    const [page, setPage] = useState(1);
    async function run(work: () => Promise<unknown>, notice: string) {
        setBusy(true);
        setError('');
        setMessage('');
        try {
            await work();
            await refresh();

            setMessage(notice);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    useEffect(() => {
        if (!message) return;
        const timeout = setTimeout(() => setMessage(''), 5000);
        return () => clearTimeout(timeout);
    }, [message]);
    const progress = data?.progress;
    const quota = data?.quota;
    const jobs: Row[] = data?.jobs || [];
    const unavailable = jobs.filter((j) => j.summary?.unavailable);
    const latestDate = jobs[0]?.summary?.sources?.geonames;
    const commonDate =
        latestDate &&
        jobs.every((j) => j.summary?.sources?.geonames === latestDate);
    const unresolved = jobs.filter((j) => Number(j.unresolved) > 0);
    const verified = jobs.reduce((n, j) => n + Number(j.verified || 0), 0);
    const eligible = jobs.filter(
        (j) =>
            j.eligible !== false &&
            !['ready', 'suggestions'].includes(j.status) &&
            !Number(j.conflicts),
    ).length;
    const syncHint =
        data?.running || data?.blocked_by_rollback
            ? ''
            : !eligible
              ? t('当前没有可检查的国家或地区')
              : t(
                    '本次最多检查 {0} 个国家／地区',
                    Math.min(eligible, data?.batch_limit ?? eligible),
                );
    const filtered = jobs
        .filter(
            (job) =>
                (!statusFilter || syncState(job.status) === statusFilter) &&
                [job.name_cn, job.name_en, job.country_code].some((value) =>
                    String(value || '')
                        .toLowerCase()
                        .includes(query.trim().toLowerCase()),
                ),
        )
        .sort((a, b) => syncOrder(a.status) - syncOrder(b.status));
    const pages = Math.max(1, Math.ceil(filtered.length / 10));
    const currentPage = Math.min(page, pages);
    const visible = filtered.slice((currentPage - 1) * 10, currentPage * 10);
    return (
        <div className="sync-content overseas-sync">
            <section className="sync-intro overseas-intro">
                <div className="batch-heading">
                    <div>
                        <h2>{t('海外区划同步')}</h2>
                        <button
                            className="schedule schedule-link"
                            onClick={openSchedule}
                            title={t('修改同步定时设置')}
                        >
                            <Icon name="clock" />
                            <span>{nextSync}</span>
                        </button>
                    </div>
                    <button
                        className="primary"
                        disabled={
                            busy ||
                            data?.running ||
                            !eligible ||
                            Boolean(data?.blocked_by_rollback)
                        }
                        aria-describedby={
                            syncHint ? 'overseas-sync-blocked' : undefined
                        }
                        title={syncHint ? syncHint : undefined}
                        onClick={() =>
                            run(
                                () => api('/version/overseas', {}),
                                '已提交海外立即同步请求，进度自动刷新',
                            )
                        }
                    >
                        {data?.running
                            ? t('海外同步进行中…')
                            : t('检查更新')}{' '}
                    </button>
                </div>
                {data?.running && !progress && (
                    <div className="batch-progress" role="status">
                        {t('等待批次进度')}
                        <progress aria-label={t('本批进度')} />
                    </div>
                )}
                {progress && (
                    <div className="batch-progress" role="status">
                        <div className="batch-heading">
                            <strong>
                                {data?.running ? t('本批进度') : t('上批结果')}{' '}
                                · {progress.processed} / {progress.total}
                            </strong>
                            <strong>
                                {Math.floor(
                                    (progress.processed * 100) / progress.total,
                                )}
                                %
                            </strong>
                        </div>
                        <progress
                            aria-label={t('本批进度')}
                            value={progress.processed}
                            max={progress.total}
                        />
                        <div className="batch-results">
                            <span>
                                {t('已完成')} {progress.completed}
                            </span>
                            <span>
                                {t('待核对')} {progress.conflicts}
                            </span>
                            {progress.ready > 0 && (
                                <span>
                                    {t('待发布')} {progress.ready}
                                </span>
                            )}
                            {progress.waiting_quota > 0 && (
                                <span>
                                    {t('等待额度')} {progress.waiting_quota}
                                </span>
                            )}
                            <span className={progress.failed ? 'error' : ''}>
                                {t('失败')} {progress.failed}
                            </span>
                        </div>
                    </div>
                )}
            </section>
            {message && (
                <p className="notice banner" role="status">
                    {t(message)}
                </p>
            )}
            {error && (
                <p className="error banner" role="alert">
                    {t(error)}
                </p>
            )}
            {!data?.blocked_by_rollback && !data?.running && syncHint && (
                <p
                    id="overseas-sync-blocked"
                    className="footnote"
                    role="status"
                >
                    {syncHint}
                </p>
            )}
            {data?.blocked_by_rollback && (
                <p className="footnote" role="status">
                    {t(
                        '海外版本 {0} 已回退，请在发布历史重新应用后继续同步。',
                        String(data.blocked_by_rollback),
                    )}
                    <button onClick={history}>{t('发布历史')}</button>
                </p>
            )}
            {commonDate && (
                <p className="footnote">
                    {t(
                        'GeoNames {0} · 已核对 {1} 个国家或地区 · 已复核 {2} 条',
                        latestDate,
                        jobs.length,
                        verified,
                    )}
                </p>
            )}
            {unresolved.length > 0 && (
                <details className="panel quota-details">
                    <summary>
                        {t(
                            'GeoNames 父级待补全 · {0} 条',
                            unresolved.reduce(
                                (n, j) => n + Number(j.unresolved),
                                0,
                            ),
                        )}
                    </summary>
                    <p>{t('已单独保存，来源更新后自动复查。')}</p>
                    {unresolved.map((j) => (
                        <span key={j.country_code}>
                            {countryName(locale, j)} {j.unresolved}　
                        </span>
                    ))}
                </details>
            )}
            {unavailable.length > 0 && (
                <details className="panel quota-details">
                    <summary>
                        {t(
                            '部分来源不可用 · {0} 个国家或地区',
                            unavailable.length,
                        )}
                    </summary>
                    {unavailable.map((j) => (
                        <p key={j.country_code}>
                            {countryName(locale, j)} ·{' '}
                            {t(j.summary.unavailable)}
                        </p>
                    ))}
                </details>
            )}
            {quota && (
                <details className="panel quota-details">
                    <summary>{t('额度与来源详情')}</summary>
                    <div className="sync-quota" aria-label={t('海外同步额度')}>
                        <div>
                            <span>{t('补查可用额度')}</span>
                            <strong>
                                {quota.configured
                                    ? `${Number(quota.api_remaining).toLocaleString(locale)} credits`
                                    : t('未配置查询账号')}
                            </strong>
                            <small>
                                {quota.configured
                                    ? t(
                                          '每日上限 {0} · 每小时上限 {1}',
                                          quota.daily?.toLocaleString(locale) ??
                                              t('未设置'),
                                          quota.hourly?.toLocaleString(
                                              locale,
                                          ) ?? t('未设置'),
                                      )
                                    : t('仍可使用免费数据包')}
                            </small>
                        </div>
                        <div>
                            <span>{t('剩余下载预算')}</span>
                            <strong>
                                {(quota.download_remaining / 1024 ** 3).toFixed(
                                    2,
                                )}{' '}
                                GB
                            </strong>
                            <small>{t('优先下载免费数据，API 用于补查')}</small>
                        </div>
                    </div>
                </details>
            )}
            <section className="panel">
                <div className="panel-title">
                    <h2>{t('海外同步任务')}</h2>
                    <span className="muted">
                        {t('共 {0} 个国家／地区 · 自动刷新', jobs.length)}
                    </span>
                </div>
                <div className="panel-toolbar sync-filters">
                    <label>
                        {t('国家／地区')}
                        <input
                            type="search"
                            placeholder={t('搜索名称或国家代码')}
                            value={query}
                            onChange={(e) => {
                                setQuery(e.target.value);
                                setPage(1);
                            }}
                        />
                    </label>
                    <label>
                        {t('任务状态')}
                        <select
                            value={statusFilter}
                            onChange={(e) => {
                                setStatusFilter(e.target.value);
                                setPage(1);
                            }}
                        >
                            <option value="">
                                {t('全部状态（{0}）', jobs.length)}
                            </option>
                            {Object.entries(syncLabels).map(
                                ([value, title]) => (
                                    <option key={value} value={value}>
                                        {t(
                                            '{0}（{1}）',
                                            t(title),
                                            jobs.filter(
                                                (job) =>
                                                    syncState(job.status) ===
                                                    value,
                                            ).length,
                                        )}
                                    </option>
                                ),
                            )}
                        </select>
                    </label>
                </div>
                {visible.length ? (
                    visible.map((job: Row) => {
                        const summary =
                            typeof job.summary === 'string'
                                ? JSON.parse(job.summary)
                                : job.summary;
                        return (
                            <details
                                className="job overseas-job"
                                key={job.country_code}
                            >
                                <summary>
                                    <div className="job-title">
                                        <strong>
                                            {countryName(locale, job) ||
                                                job.country_code}
                                        </strong>
                                        <SyncStatus status={job.status} />
                                        {summary?.changes > 0 &&
                                            [
                                                'conflicts',
                                                'suggestions',
                                            ].includes(job.status) && (
                                                <span className="muted">
                                                    {t(
                                                        '{0} 项建议',
                                                        summary.changes,
                                                    )}
                                                </span>
                                            )}
                                        <span className="muted">
                                            {job.country_code}
                                        </span>
                                        {Number(job.conflicts) > 0 && (
                                            <span className="muted">
                                                {t(
                                                    '待核实 {0} 项',
                                                    Number(
                                                        job.conflicts || 0,
                                                    ).toLocaleString(locale),
                                                )}
                                            </span>
                                        )}
                                    </div>
                                    <span className="overseas-job-toggle">
                                        {t('详情与操作 ')}
                                        <Icon name="plus" />
                                    </span>
                                </summary>
                                <div className="overseas-job-body">
                                    {summary && (
                                        <p className="muted">
                                            {t(
                                                '计划修改 {0} 项 · 待核实 {1} 项 · 未纳入当前映射范围 {2} 项',
                                                summary.changes || 0,
                                                Number(job.conflicts || 0),
                                                summary.skipped || 0,
                                            )}
                                        </p>
                                    )}
                                    <p className="muted">
                                        {t('最近检查')}：
                                        {job.updated_at
                                            ? new Date(
                                                  job.updated_at,
                                              ).toLocaleString(locale)
                                            : '—'}{' '}
                                        ·{' '}
                                        {t(
                                            job.status === 'ready'
                                                ? '修改尚未生效，请预览并发布'
                                                : job.status === 'waiting_quota'
                                                  ? '等待下载预算恢复'
                                                  : job.status === 'failed'
                                                    ? '将按计划自动重试，也可从顶部检查更新'
                                                    : job.status === 'completed'
                                                      ? '本次检查已完成'
                                                      : [
                                                              'conflicts',
                                                              'suggestions',
                                                          ].includes(job.status)
                                                        ? '核对后继续'
                                                        : job.status ===
                                                            'fetching'
                                                          ? '同步中'
                                                          : '等待中',
                                        )}
                                    </p>
                                    <div className="tools">
                                        {job.status === 'ready' && (
                                            <>
                                                <button
                                                    className="primary"
                                                    onClick={() =>
                                                        setPreview(
                                                            `overseas:${job.country_code}`,
                                                        )
                                                    }
                                                >
                                                    {t('预览并发布')}
                                                </button>
                                                <button
                                                    onClick={() =>
                                                        setCountry(
                                                            job.country_code,
                                                        )
                                                    }
                                                >
                                                    {t('查看已决定项目')}
                                                </button>
                                            </>
                                        )}

                                        {job.eligible !== false &&
                                            [
                                                'failed',
                                                'completed',
                                                'pending',
                                                'waiting_quota',
                                            ].includes(job.status) && (
                                                <button
                                                    disabled={
                                                        busy ||
                                                        data?.running ||
                                                        (job.status ===
                                                            'waiting_quota' &&
                                                            Number(
                                                                quota?.download_remaining ||
                                                                    0,
                                                            ) <= 0) ||
                                                        Boolean(
                                                            data?.blocked_by_rollback,
                                                        )
                                                    }
                                                    onClick={() =>
                                                        run(
                                                            () =>
                                                                api(
                                                                    '/version/overseas',
                                                                    {
                                                                        country:
                                                                            job.country_code,
                                                                    },
                                                                ),
                                                            '已提交该国家的立即同步请求',
                                                        )
                                                    }
                                                >
                                                    {job.status === 'failed'
                                                        ? t('重试')
                                                        : t('立即同步 ')}
                                                    <Icon name="external" />
                                                </button>
                                            )}
                                        {['conflicts', 'suggestions'].includes(
                                            job.status,
                                        ) && (
                                            <button
                                                disabled={busy}
                                                onClick={() =>
                                                    setCountry(job.country_code)
                                                }
                                            >
                                                {summary?.changes
                                                    ? t('处理')
                                                    : t(
                                                          Number(job.conflicts)
                                                              ? '处理 {0} 项冲突'
                                                              : '重新核对',
                                                          job.conflicts,
                                                      )}
                                            </button>
                                        )}
                                        {['conflicts', 'suggestions'].includes(
                                            job.status,
                                        ) &&
                                            job.eligible !== false && (
                                                <button
                                                    disabled={
                                                        busy ||
                                                        data?.running ||
                                                        Boolean(
                                                            data?.blocked_by_rollback,
                                                        )
                                                    }
                                                    onClick={() => {
                                                        if (
                                                            confirm(
                                                                t(
                                                                    '重新获取来源并更新建议？已变化的项目需重新确认。',
                                                                ),
                                                            )
                                                        )
                                                            void run(
                                                                () =>
                                                                    api(
                                                                        '/version/overseas',
                                                                        {
                                                                            country:
                                                                                job.country_code,
                                                                            refresh_pending: true,
                                                                        },
                                                                    ),
                                                                '已提交该国家的立即同步请求',
                                                            );
                                                    }}
                                                >
                                                    {t('重新获取来源')}
                                                </button>
                                            )}
                                        {job.release_version && (
                                            <span className="muted">
                                                {t(
                                                    '最近发布 {0}',
                                                    String(job.release_version),
                                                )}
                                            </span>
                                        )}
                                    </div>
                                    {summary?.unavailable && (
                                        <p className="error">
                                            {t(summary.unavailable)}
                                        </p>
                                    )}
                                    {job.last_error && (
                                        <p className="error">
                                            {t(job.last_error)}
                                        </p>
                                    )}
                                    {job.source_versions && (
                                        <details>
                                            <summary>
                                                {t('来源数据详情')}
                                            </summary>
                                            <pre>
                                                {JSON.stringify(
                                                    typeof job.source_versions ===
                                                        'string'
                                                        ? JSON.parse(
                                                              job.source_versions,
                                                          )
                                                        : job.source_versions,
                                                    null,
                                                    2,
                                                )}
                                            </pre>
                                        </details>
                                    )}
                                </div>
                            </details>
                        );
                    })
                ) : (
                    <div className="empty">
                        {jobs.length
                            ? t('没有符合条件的任务，请调整搜索或筛选。')
                            : t('初始化区划数据后，将自动识别海外国家。')}
                    </div>
                )}
                <footer className="panel-footer">
                    <span>
                        {t(
                            '匹配 {0} 个 · 第 {1} / {2} 页 · 每页 10 个',
                            filtered.length,
                            currentPage,
                            pages,
                        )}
                    </span>
                    <div className="tools">
                        <button
                            disabled={currentPage <= 1}
                            onClick={() => setPage(currentPage - 1)}
                        >
                            {t('上一页')}
                        </button>
                        <button
                            disabled={currentPage >= pages}
                            onClick={() => setPage(currentPage + 1)}
                        >
                            {t('下一页')}
                        </button>
                    </div>
                </footer>
            </section>
        </div>
    );
}
