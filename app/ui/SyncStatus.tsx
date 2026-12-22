'use client';
import { useI18n } from './I18n';

export function syncState(status: string) {
    if (['conflicts', 'ready', 'suggestions'].includes(status)) return 'review';
    if (['fetching', 'applying', 'running'].includes(status)) return 'running';
    if (status === 'completed') return 'completed';
    if (['failed', 'partial'].includes(status)) return 'failed';
    return 'waiting';
}
export const syncLabels: Record<string, string> = {
    review: '待确认',
    running: '进行中',
    completed: '已完成',
    failed: '异常',
    waiting: '等待中',
};
export function syncOrder(status: string) {
    return ['review', 'failed', 'running', 'waiting', 'completed'].indexOf(
        syncState(status),
    );
}
export default function SyncStatus({ status }: { status: string }) {
    const { t } = useI18n();
    return (
        <span className={`badge ${syncState(status)}`}>
            {t(syncLabels[syncState(status)])}
        </span>
    );
}
