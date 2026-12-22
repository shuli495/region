'use client';
import { useState } from 'react';
import { useI18n } from './I18n';
import { countryName } from './locale';
import Icon from './Icon';

type Row = Record<string, any>;
export function reviewQueue(status: Row) {
    const jobs: Row[] = status.overseas?.jobs || [];
    const china: Row[] = [...status.jobs];
    if (
        status.next_job &&
        !china.some((j) => j.version === status.next_job.version)
    )
        china.unshift(status.next_job);
    const conflicts = [...china, ...jobs].filter((j) =>
        ['conflicts', 'suggestions'].includes(j.status),
    );
    const reviews: Row[] = status.reviews || [];
    return { china, jobs, conflicts, reviews };
}

export default function ReviewQueue({
    queue,
    busy,
    prepareChina,
    retain,
    preview,
    resolve,
    sync,
    edit,
}: {
    busy: boolean;
    prepareChina: (version: number) => void;
    retain: (code: string) => void;
    queue: ReturnType<typeof reviewQueue>;
    preview: (id: string) => void;
    resolve: (job: Row) => void;
    sync: () => void;
    edit: () => void;
}) {
    const { t, locale } = useI18n();
    const [query, setQuery] = useState('');
    const [filter, setFilter] = useState('');
    const [page, setPage] = useState(1);
    const { reviews, conflicts } = queue;
    const proposed = (job?: Row) =>
        job?.summary?.quality
            ? 0
            : Number(job?.summary?.groups?.update?.count || 0) +
              Number(job?.summary?.groups?.add?.count || 0);
    const batches: { review?: Row; job?: Row }[] = [
        ...reviews.map((review) => ({
            review,
            job: queue.jobs.find(
                (j) => review.id === `overseas:${j.country_code}`,
            ),
        })),
        ...conflicts
            .map((job) => ({ job }))
            .sort((a, b) => proposed(b.job) - proposed(a.job)),
    ];
    if (!batches.length)
        return (
            <div className="panel queue-empty">
                <Icon name="list" />
                <h2>{t('暂无待处理的变更')}</h2>
                <button onClick={sync}>{t('数据同步')}</button>{' '}
                <button onClick={edit}>{t('区划数据')}</button>
            </div>
        );
    const filtered = batches.filter(({ review, job }) => {
        if (filter === 'verified' && !Number(job?.verified)) return false;
        if (filter === 'proposed' && (review || !proposed(job))) return false;
        if (
            filter === 'attention' &&
            (review ||
                !(
                    job?.summary?.quality ||
                    job?.summary?.advice?.attention ||
                    job?.summary?.groups?.attention?.count
                ))
        )
            return false;
        if (
            filter === 'defer' &&
            (review ||
                !(
                    job?.summary?.advice?.defer ||
                    job?.summary?.advice?.exclude ||
                    job?.summary?.groups?.dependent
                ))
        )
            return false;
        if (filter === 'ready' && !review) return false;
        if (filter === 'conflicts' && (review || job?.country_code))
            return false;
        return [
            review?.title,
            job?.name_cn,
            job?.name_en,
            job?.country_code,
            job?.version,
            job?.version && t('中国区划'),
        ]
            .join(' ')
            .toLowerCase()
            .includes(query.trim().toLowerCase());
    });
    const pages = Math.max(1, Math.ceil(filtered.length / 10));
    const current = Math.min(page, pages);
    return (
        <section className="panel queue">
            <div className="panel-toolbar">
                <div className="queue-filters">
                    {[
                        ['', t('全部'), batches.length],
                        ['ready', t('待发布'), reviews.length],
                        [
                            'verified',
                            t('已复核'),
                            queue.jobs.filter((j) => Number(j.verified) > 0)
                                .length,
                        ],
                        [
                            'proposed',
                            t('处理'),
                            conflicts.filter((j) => proposed(j)).length,
                        ],
                        [
                            'attention',
                            t('需要关注'),
                            conflicts.filter(
                                (j) =>
                                    j.summary?.quality ||
                                    j.summary?.advice?.attention ||
                                    j.summary?.groups?.attention,
                            ).length,
                        ],
                        [
                            'defer',
                            t('暂缓处理'),
                            conflicts.filter(
                                (j) =>
                                    j.summary?.advice?.defer ||
                                    j.summary?.advice?.exclude ||
                                    j.summary?.groups?.dependent,
                            ).length,
                        ],
                        [
                            'conflicts',
                            t('中国区划'),
                            conflicts.filter((j) => !j.country_code).length,
                        ],
                    ]
                        .filter(([id, , count]) => id !== 'conflicts' || count)
                        .map(([id, label, count]) => (
                            <button
                                key={id}
                                aria-pressed={filter === id}
                                onClick={() => {
                                    setFilter(String(id));
                                    setPage(1);
                                }}
                            >
                                {label} {count}
                            </button>
                        ))}
                </div>
                <input
                    type="search"
                    aria-label={t('搜索地区或批次')}
                    placeholder={t('搜索地区或批次')}
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setPage(1);
                    }}
                />
            </div>
            {filtered
                .slice((current - 1) * 10, current * 10)
                .map(({ review, job }) => {
                    const code = job?.country_code;
                    const title = code
                        ? countryName(locale, job)
                        : review?.source === 'manual'
                          ? t(
                                Number(review.scope) === 2
                                    ? '中国区划'
                                    : '海外区划',
                            )
                          : review?.title ||
                            `${t('中国区划')} · ${job?.version}`;
                    const count = Number(
                        code ? job?.conflicts : job?.summary?.pending,
                    );
                    return (
                        <article
                            className="queue-row"
                            key={review?.id || code || job?.version}
                        >
                            <div>
                                <strong>{title}</strong>
                                {Number(job?.verified) > 0 && (
                                    <span className="badge completed">
                                        {t('已复核')} {job?.verified}
                                    </span>
                                )}
                                <small>
                                    {review?.source === 'manual'
                                        ? t('手动修改')
                                        : code
                                          ? `${t('海外同步')} · ${code}`
                                          : t('中国区划同步')}
                                </small>
                            </div>
                            <span>
                                {review ? (
                                    t(
                                        '新增 {0} · 修改 {1} · 删除 {2}',
                                        review.summary.added,
                                        review.summary.changed,
                                        review.summary.removed,
                                    )
                                ) : job?.summary?.quality ? (
                                    t(job.summary.quality)
                                ) : code && job?.summary?.advice ? (
                                    <>
                                        {t(
                                            '推荐 {0} · 需关注 {1}',
                                            proposed(job),
                                            Number(
                                                job.summary.advice.attention ||
                                                    0,
                                            ) +
                                                Number(
                                                    job.summary.groups
                                                        ?.attention?.count || 0,
                                                ),
                                        )}
                                        <small>
                                            {t(
                                                '暂缓 {0} · 不收录 {1}',
                                                Number(
                                                    job.summary.advice.defer ||
                                                        0,
                                                ) +
                                                    Number(
                                                        job.summary.groups
                                                            ?.dependent
                                                            ?.count || 0,
                                                    ),
                                                job.summary.advice.exclude || 0,
                                            )}
                                        </small>
                                    </>
                                ) : count ? (
                                    t('待核实 {0} 项', count)
                                ) : (
                                    t('待核对')
                                )}
                            </span>
                            <div className="tools">
                                {code && review?.summary?.selection && (
                                    <button
                                        disabled={busy}
                                        onClick={() => resolve(job!)}
                                    >
                                        {t('追加变更')}
                                    </button>
                                )}
                                {code && !review && (
                                    <button
                                        disabled={busy}
                                        onClick={() => retain(code)}
                                    >
                                        {t('全部保持当前')}
                                    </button>
                                )}
                                {!code &&
                                    !review &&
                                    job?.status === 'conflicts' && (
                                        <button
                                            disabled={busy}
                                            className="primary"
                                            onClick={() => {
                                                if (
                                                    confirm(
                                                        t(
                                                            '按官方编号匹配同名区划，合并空白重复项，保留未匹配地区及下级。生成预览？',
                                                        ),
                                                    )
                                                )
                                                    prepareChina(job.version);
                                            }}
                                        >
                                            {t('按官方编号整理')}
                                        </button>
                                    )}
                                <button
                                    disabled={busy}
                                    className={review ? 'primary' : ''}
                                    onClick={() =>
                                        review
                                            ? preview(review.id)
                                            : resolve(job!)
                                    }
                                >
                                    {review
                                        ? t('预览并发布')
                                        : code && job?.summary?.changes
                                          ? t('处理')
                                          : t('核对差异')}{' '}
                                    <Icon name="arrow" />
                                </button>
                            </div>
                        </article>
                    );
                })}
            {!filtered.length && (
                <div className="empty">{t('没有匹配的批次')}</div>
            )}
            {pages > 1 && (
                <footer className="pagination">
                    <button
                        disabled={current === 1}
                        onClick={() => setPage(current - 1)}
                    >
                        {t('上一页')}
                    </button>
                    {current} / {pages}
                    <button
                        disabled={current === pages}
                        onClick={() => setPage(current + 1)}
                    >
                        {t('下一页')}
                    </button>
                </footer>
            )}
        </section>
    );
}
