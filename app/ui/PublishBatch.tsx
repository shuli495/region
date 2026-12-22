'use client';
import { useState } from 'react';
import { useI18n } from './I18n';
import Modal from './Modal';
type Row = Record<string, any>;
export default function PublishBatch({
    reviews,
    api,
    refresh,
}: {
    reviews: Row[];
    api: (path: string, body: unknown) => Promise<any>;
    refresh: () => Promise<void>;
}) {
    const { t } = useI18n();
    const [batch, setBatch] = useState<Row[]>([]);
    const [done, setDone] = useState(0);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const total = (key: string) =>
        batch.reduce((sum, r) => sum + Number(r.summary[key] || 0), 0);
    async function publish() {
        setBusy(true);
        setError('');
        let index = done;
        try {
            for (; index < batch.length; index++) {
                const { id, fingerprint } = batch[index];
                const result = await api('/version/reviews/publish', {
                    id,
                    fingerprint,
                });
                if (result?.status !== 'completed')
                    throw new Error(t('建议已变化，请重新核对'));
                setDone(index + 1);
            }
            setMessage(t('已发布 {0} 个批次', index));
            setBatch([]);
        } catch (e: any) {
            setError(batch[index].title + ' · ' + t(e.message));
        } finally {
            try {
                await refresh();
            } catch (e: any) {
                setMessage(e.message);
            }
            setBusy(false);
        }
    }
    return (
        <>
            {message && (
                <div role="status" className="notice banner">
                    {message}
                </div>
            )}
            {reviews.length > 1 && (
                <div className="review-callout">
                    <strong>{t('{0} 个批次待发布', reviews.length)}</strong>
                    <button
                        className="primary"
                        disabled={busy}
                        onClick={() => {
                            setBatch(
                                [...reviews].sort(
                                    (a, b) => Number(b.scope) - Number(a.scope),
                                ),
                            );
                            setDone(0);
                            setError('');
                            setMessage('');
                        }}
                    >
                        {t('批量预览并发布')}
                    </button>
                </div>
            )}
            {batch.length > 0 && (
                <Modal
                    wide
                    busy={busy}
                    close={() => setBatch([])}
                    label="batch-heading"
                    className="review-workspace"
                >
                    <div className="panel-title">
                        <h2 id="batch-heading">{t('批量发布')}</h2>
                        <button disabled={busy} onClick={() => setBatch([])}>
                            {t('关闭')}
                        </button>
                    </div>
                    <p>{t('按批次依次生效，遇到变化时暂停。')}</p>
                    <strong>
                        {t(
                            '新增 {0} · 修改 {1} · 删除 {2}',
                            total('added'),
                            total('changed'),
                            total('removed'),
                        )}
                    </strong>
                    {batch.map((r, i) => (
                        <div className="job" key={r.id}>
                            {i < done ? '✓ ' : ''}
                            {r.title} ·{' '}
                            {t(
                                '新增 {0} · 修改 {1} · 删除 {2}',
                                r.summary.added,
                                r.summary.changed,
                                r.summary.removed,
                            )}
                        </div>
                    ))}
                    <div className="review-batch preview-actions">
                        {error && (
                            <span role="alert" className="error">
                                {error}
                            </span>
                        )}
                        <span role="status">
                            {done} / {batch.length}
                        </span>
                        <button
                            className="primary"
                            disabled={busy}
                            onClick={publish}
                        >
                            {busy
                                ? t('发布中')
                                : done
                                  ? t('继续发布')
                                  : t('确认并发布')}
                        </button>
                    </div>
                </Modal>
            )}
        </>
    );
}
