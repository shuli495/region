'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import ScheduleFields from './ScheduleFields';
import ApiAccessPanel from './ApiAccessPanel';
import OverseasAdvice from './OverseasAdvice';
import OverseasSyncPanel from './OverseasSyncPanel';
import PublishBatch from './PublishBatch';
import ReviewQueue, { reviewQueue } from './ReviewQueue';
import SettingsPanel from './SettingsPanel';
import EditionPanel from './EditionPanel';
import RegionLogo from './RegionLogo';
import RepositoryLink from './RepositoryLink';
import Modal from './Modal';
import VersionSelect from './VersionSelect';
import { countryName } from './locale';
import { releaseTimelineRows } from '../common/ReleaseVersions';
import { ConflictWorkspace, ReviewPreview, FieldDiff } from './ReviewWorkspace';
import SyncStatus, { syncOrder } from './SyncStatus';
import { defaultRegionLogo } from '../service/RegionLogos';
import Icon, { type IconName } from './Icon';
import { useI18n, LanguageSwitcher } from './I18n';
import { defaultSchedule, type SyncSchedule } from '../service/SyncSchedule';

type Row = Record<string, any>;
type Page = { records: Row[]; has_more: boolean; next_after_id: number | null };
const empty: Page = { records: [], has_more: false, next_after_id: null };
const labels: Record<string, string> = {
    create: '新增',
    update: '修改',
    delete: '删除',
    completed: '已完成',
    fetching: '抓取中',
    applying: '发布中',
    conflicts: '待处理冲突',
    failed: '失败待重试',
    draft: '草稿',
    applied: '已发布',
    rolled_back: '已回退',
    manual: '手动修订',
    auto: '自动同步',
    patch: '数据补丁',
    overseas: '海外同步',
    keep_local: '保留本地',
    delete_local: '删除本地',
    replace_code: '采用新代码',
    prefer_remote: '接口优先',
};
const levels: Record<number, string> = {
    110: '大洲',
    210: '国家',
    310: '省',
    320: '自治区',
    410: '直辖市',
    420: '特别行政区',
    510: '地级市',
    520: '地区',
    530: '自治州',
    540: '盟',
    610: '市辖区 / 县级市',
    620: '县',
    630: '自治县',
    640: '旗',
    650: '自治旗',
    660: '特区',
    670: '林区',
    710: '镇',
    720: '乡',
    730: '民族乡',
    740: '苏木',
    750: '民族苏木',
    760: '街道',
    770: '区公所',
    780: '兵团',
    790: '乡级管理区',
    810: '村',
    820: '社区',
};
function parseSummary(value: any) {
    return typeof value === 'string' ? JSON.parse(value) : value || {};
}
function releaseTitle(title: string) {
    return title
        .replace(/国内/g, '中国')
        .replace(/(?:海外数据同步|中国区划同步)(?:\s*·\s*\d+)?$/, '')
        .trim();
}
function Badge({ value }: { value: string }) {
    const { t } = useI18n();
    return (
        <span className={`badge ${value}`}>{t(labels[value] || value)}</span>
    );
}

export default function Dashboard() {
    const { t, locale } = useI18n();
    const date = (value: string) =>
        value ? new Date(value).toLocaleString(locale, { hour12: false }) : '—';
    const [tab, setTab] = useState('sync');
    const [syncView, setSyncView] = useState('packages');
    const [adviceCode, setAdviceCode] = useState('');
    const [country, setCountry] = useState('');
    const [outcome, setOutcome] = useState('');
    const historyTabs = [
        ['pending', '待处理'],
        ['releases', '发布历史'],
        ['changes', '操作记录'],
        ['packages', '数据包'],
    ];
    function navigate(id: string) {
        setTab(id);
        setOutcome('');
        setError('');
        setNotice('');
        window.scrollTo(0, 0);
    }
    const [scheduleDraft, setScheduleDraft] = useState<SyncSchedule | null>(
        null,
    );
    const [scheduleError, setScheduleError] = useState('');
    const [releaseAction, setReleaseAction] = useState<{
        version: number;
        action: 'apply' | 'rollback';
    } | null>(null);
    const [releaseActionError, setReleaseActionError] = useState('');
    function openSchedule() {
        setScheduleDraft({ ...(status.schedule || defaultSchedule) });
        setScheduleError('');
    }
    const [accessRevision, setAccessRevision] = useState(0);
    const [token, setToken] = useState('');
    const [credential, setCredential] = useState('');
    const [authenticated, setAuthenticated] = useState(false);
    const [status, setStatus] = useState<Row>({ versions: [], jobs: [] });
    const [releases, setReleases] = useState<
        (Row & { version: number; title: string })[]
    >([]);
    const [releaseHistory, setReleaseHistory] = useState<Row[]>([]);
    const timelineReleases = releaseTimelineRows(
        releaseHistory,
        Number(status.global_version?.version || 0),
    );
    const [releasesMore, setReleasesMore] = useState(false);
    const [releasesLoading, setReleasesLoading] = useState(false);
    const releaseLoadingRef = useRef(false);
    const releaseRequestRef = useRef(0);
    const [changes, setChanges] = useState<Page>(empty);
    const [unassigned, setUnassigned] = useState(false);
    const [releaseFilter, setReleaseFilter] = useState('');
    const [regions, setRegions] = useState<Page>(empty);
    const [trail, setTrail] = useState<Row[]>([]);
    const [filter, setFilter] = useState('');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(false);
    const [editor, setEditor] = useState<Row | null>(null);
    const [conflictVersion, setConflictVersion] = useState<number | null>(null);
    const [preview, setPreview] = useState('');
    const requestId = useRef(0);
    const changesRequestId = useRef(0);
    const canEdit = trail.some(
        (row) => row.name_cn === '中国' && row.level_type < 300,
    );
    const parent = trail.at(-1);
    const api = useCallback(
        async (path: string, body?: unknown, auth = token) => {
            const response = await fetch(path, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    Authorization: `Bearer ${encodeURIComponent(auth)}`,
                    'X-Region-Token-Encoding': 'uri',
                    ...(body === undefined
                        ? {}
                        : { 'Content-Type': 'application/json' }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                cache: 'no-store',
            });
            const payload = await response.json();
            if (!response.ok)
                throw new Error(
                    payload.data?.message ||
                        t('请求失败 ({0})', response.status),
                );
            return payload.data;
        },
        [token, t],
    );
    const refreshSequence = useRef(0);
    const refresh = useCallback(async () => {
        const sequence = ++refreshSequence.current;
        const [nextStatus, nextReleases] = await Promise.all([
            api('/version'),
            api('/version/releases'),
        ]);
        if (sequence !== refreshSequence.current) return;
        setStatus(nextStatus);
        setReleases(nextReleases);
    }, [api]);
    const loadReleaseHistory = useCallback(
        async (after = 0) => {
            if (after && releaseLoadingRef.current) return;
            const request = ++releaseRequestRef.current;
            releaseLoadingRef.current = true;
            setReleasesLoading(true);
            try {
                const data = await api(
                    `/version/releases?timeline=true&limit=20&after_version=${after}`,
                );
                if (request !== releaseRequestRef.current) return;
                setReleaseHistory((previous) =>
                    after
                        ? [
                              ...previous,
                              ...data.records.filter(
                                  (row: Row) =>
                                      !previous.some(
                                          (item) =>
                                              item.version === row.version,
                                      ),
                              ),
                          ]
                        : data.records,
                );
                setReleasesMore(data.has_more);
            } finally {
                if (request === releaseRequestRef.current) {
                    releaseLoadingRef.current = false;
                    setReleasesLoading(false);
                }
            }
        },
        [api],
    );
    useEffect(() => {
        if (authenticated && tab === 'releases')
            void loadReleaseHistory().catch((e) => setError(e.message));
    }, [
        authenticated,
        tab,
        loadReleaseHistory,
        status.global_version?.version,
        status.global_version?.effective_versions?.china,
        status.global_version?.effective_versions?.overseas,
    ]);
    const loadRegions = useCallback(
        async (after = 0) => {
            const id = ++requestId.current;
            setLoading(true);
            try {
                const query = new URLSearchParams({
                    size: '100',
                    columns: 'parent_id',
                });
                for (const column of [
                    'name_local',
                    'name_pinyin',
                    'name_jianpin',
                    'lat',
                    'lng',
                ])
                    query.append('columns', column);
                if (parent) query.set('parent_id', String(parent.id));
                if (after) query.set('after_id', String(after));
                const data = await api(`/version/regions?${query}`);
                if (id === requestId.current)
                    setRegions((previous) => ({
                        ...data,
                        records: after
                            ? [...previous.records, ...data.records]
                            : data.records,
                    }));
            } finally {
                if (id === requestId.current) setLoading(false);
            }
        },
        [api, parent],
    );
    const loadChanges = useCallback(
        async (after = 0) => {
            const id = ++changesRequestId.current;
            if (
                releaseFilter &&
                (!/^\d+$/.test(releaseFilter) ||
                    Number(releaseFilter) < 1 ||
                    Number(releaseFilter) > 4294967295)
            ) {
                setChanges(empty);
                return;
            }
            const query = new URLSearchParams({
                limit: '100',
                grouped: 'true',
            });
            if (unassigned) query.set('unassigned', 'true');
            if (releaseFilter) query.set('version', releaseFilter);
            if (after) query.set('after_id', String(after));
            const data = await api(`/version/changes?${query}`);
            if (id !== changesRequestId.current) return;
            setChanges((previous) => ({
                ...data,
                records: after
                    ? [...previous.records, ...data.records]
                    : data.records,
            }));
        },
        [api, unassigned, releaseFilter],
    );
    useEffect(() => {
        if (authenticated && tab === 'regions') {
            setRegions(empty);
            void loadRegions().catch((e) => setError(e.message));
        }
    }, [authenticated, tab, loadRegions]);
    useEffect(() => {
        if (authenticated && tab === 'changes') {
            const timer = setTimeout(
                () => void loadChanges().catch((e) => setError(e.message)),
                200,
            );
            return () => {
                clearTimeout(timer);
                changesRequestId.current++;
            };
        }
    }, [authenticated, tab, loadChanges]);
    useEffect(() => {
        if (!authenticated) return;
        const timer = setInterval(
            () => {
                if (document.hidden) return;
                void refresh().catch((e) => setError(e.message));
            },
            status.edition?.job?.status === 'running' ? 1800 : 10000,
        );
        return () => clearInterval(timer);
    }, [
        authenticated,
        refresh,
        api,
        conflictVersion,
        status.edition?.job?.status,
    ]);
    useEffect(() => {
        if (!notice) return;
        const timeout = setTimeout(() => setNotice(''), 5000);
        return () => clearTimeout(timeout);
    }, [notice]);
    async function action(work: () => Promise<void>, message: string) {
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await work();
            setNotice(message);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    async function login(event: React.FormEvent) {
        event.preventDefault();
        await action(async () => {
            const [nextStatus, nextReleases] = await Promise.all([
                api('/version', undefined, credential),
                api('/version/releases', undefined, credential),
            ]);
            setToken(credential);
            setCredential('');
            setStatus(nextStatus);
            setReleases(nextReleases);
            const ed = nextStatus.edition;
            const showPackages =
                nextStatus.fullSync?.empty ||
                ed?.job?.status === 'preview' ||
                ed?.job?.status === 'running' ||
                ed?.latest?.version !== ed?.installed;
            setSyncView(
                showPackages
                    ? 'packages'
                    : nextStatus.next_job || !nextStatus.overseas?.running
                      ? 'china'
                      : 'overseas',
            );
            setAuthenticated(true);
        }, '');
    }
    async function mutate(path: string, body: unknown, message: string) {
        await action(async () => {
            await api(path, body);
            await refresh();
            if (tab === 'releases') await loadReleaseHistory();
            if (tab === 'changes') await loadChanges();
        }, message);
    }
    function showConflicts(version: number) {
        setConflictVersion(version);
    }
    const queue = reviewQueue(status);
    const adviceJob = queue.jobs.find((job) => job.country_code === adviceCode);
    function openOverseas(code: string) {
        const job = queue.jobs.find((j) => j.country_code === code);
        if (
            job?.summary?.groups &&
            Object.keys(job.summary.groups).length &&
            job.status !== 'fetching'
        )
            setAdviceCode(code);
        else setCountry(code);
    }
    const chinaJob = status.next_job;
    const chinaSyncHint = ['ready', 'conflicts'].includes(chinaJob?.status)
        ? t('当前批次尚待确认，请先处理差异或发布。')
        : '';
    const chinaRunning =
        ['fetching', 'applying'].includes(chinaJob?.status) && status.running;
    const hasLegacyChanges =
        Number(status.legacy?.unassigned || 0) +
            Number(status.legacy?.drafts || 0) >
        0;
    const pendingCount =
        queue.reviews.length +
        queue.conflicts.length +
        Number(hasLegacyChanges);
    const edition = status.edition;
    const hasEdition = Boolean(
        edition?.latest && edition.installed !== edition.latest.version,
    );
    const initializing = status.fullSync?.empty || status.fullSync?.running;
    const activeCountry = queue.jobs.find((j) =>
        status.overseas?.progress
            ? j.country_code === status.overseas.progress.current
            : j.status === 'fetching',
    );
    const sourceStatus = (id: string) => {
        if (id === 'packages')
            return edition?.job?.status === 'running'
                ? t('处理中…')
                : hasEdition
                  ? t('待更新')
                  : '';
        if (id === 'china')
            return chinaRunning
                ? t('同步中')
                : chinaJob?.status === 'failed'
                  ? t('重试')
                  : chinaJob?.status === 'ready'
                    ? t('待发布')
                    : chinaJob?.status === 'conflicts'
                      ? t('待核对')
                      : '';
        const errors = queue.jobs.filter(
            (job) => job.status === 'failed',
        ).length;
        if (status.overseas?.running) return t('同步中');
        return errors ? t('{0} 项异常', errors) : '';
    };
    const publishedReleases = releases.filter(
        (release) => release.status !== 'draft',
    );
    const invalidReleaseFilter =
        releaseFilter !== '' &&
        (!/^\d+$/.test(releaseFilter) ||
            Number(releaseFilter) < 1 ||
            Number(releaseFilter) > 4294967295);
    const nextSyncText = (source: string) => {
        const next = status.next_sync?.[source];
        return next?.at
            ? new Date(next.at).toLocaleString(locale, {
                  timeZone: 'Asia/Shanghai',
                  hour12: false,
              }) + t('（北京时间）')
            : t(next?.note || '正在计算…');
    };
    const current = status.versions.find((v: Row) => Number(v.scope) === 2);
    const overseasVersion = status.versions.find(
        (v: Row) => Number(v.scope) === 3,
    );
    const currentVersion = (scope: number) =>
        Number(
            status.versions.find((v: Row) => Number(v.scope) === scope)
                ?.version || 0,
        );
    const tabs = [
        { id: 'sync', icon: 'refresh', title: t('数据同步') },
        { id: 'releases', icon: 'history', title: t('变更与发布') },
        { id: 'regions', icon: 'globe', title: t('区划数据') },
        { id: 'keys', icon: 'key', title: t('授权 Key') },
        { id: 'usage', icon: 'chart', title: t('用量统计') },
        { id: 'settings', icon: 'settings', title: t('配置') },
    ] satisfies { id: string; icon: IconName; title: string }[];
    const active = tabs.find(
        (item) =>
            item.id ===
            (['pending', 'changes', 'packages'].includes(tab)
                ? 'releases'
                : tab),
    )!;
    if (!authenticated)
        return (
            <main className="login">
                <LanguageSwitcher floating />
                <section className="login-art">
                    <span className="eyebrow">
                        REGION / DATA INFRASTRUCTURE
                    </span>
                    <div className="globe" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                        <b>R.</b>
                    </div>
                    <h1>
                        {t('让每一处变化，')}
                        <br />
                        {t('都有迹可循。')}
                    </h1>
                    <p>{t('全球行政区划 · 数据管理 · 版本演进')}</p>
                    <span className="edition">REGION CONTROL / 01</span>
                </section>
                <section className="login-form">
                    <div className="login-inner">
                        <span className="brand">
                            Region<span>{t(' / 控制台')}</span>
                        </span>
                        <h2>{t('连接你的数据')}</h2>
                        <p className="muted">
                            {t('输入管理员令牌，进入行政区划工作台。')}
                        </p>
                        <form onSubmit={login}>
                            <label>
                                {t('管理令牌')}
                                <input
                                    autoFocus
                                    type="password"
                                    required
                                    autoComplete="off"
                                    value={credential}
                                    onChange={(e) =>
                                        setCredential(e.target.value)
                                    }
                                    placeholder="REGION_ADMIN_TOKEN"
                                />
                            </label>
                            <button className="primary" disabled={busy}>
                                {busy ? t('连接中…') : t('进入控制台')}{' '}
                                {!busy && <Icon name="arrow" />}
                            </button>
                        </form>
                        {error && (
                            <p role="alert" className="error">
                                {t(error)}
                            </p>
                        )}
                        <p>
                            <a className="text" href="/docs">
                                {t('无需登录，查看 API 文档 ')}
                                <Icon name="arrow" />
                            </a>
                        </p>
                        <p className="footnote">
                            {t(
                                '令牌仅保存在当前页面内存中，刷新后需重新连接。',
                            )}
                            <br />
                            {t(
                                '未配置令牌时，请从服务启动控制台复制自动生成的令牌。',
                            )}
                        </p>
                    </div>
                </section>
            </main>
        );
    return (
        <div className="shell">
            <aside className="sidebar">
                <a className="brand" href="/">
                    Region<span className="brand-dot">.</span>
                </a>
                <span className="eyebrow">{t('行政区划控制台')}</span>
                <nav aria-label={t('主导航')}>
                    {tabs.map((item) => (
                        <button
                            key={item.id}
                            className={
                                tab === item.id ||
                                (item.id === 'releases' &&
                                    [
                                        'pending',
                                        'releases',
                                        'changes',
                                        'packages',
                                    ].includes(tab))
                                    ? 'active'
                                    : ''
                            }
                            aria-current={
                                tab === item.id ||
                                (item.id === 'releases' &&
                                    [
                                        'pending',
                                        'releases',
                                        'changes',
                                        'packages',
                                    ].includes(tab))
                                    ? 'page'
                                    : undefined
                            }
                            onClick={() => {
                                navigate(
                                    item.id === 'releases'
                                        ? 'pending'
                                        : item.id,
                                );
                            }}
                        >
                            <Icon name={item.icon} className="nav-icon" />
                            <span>{item.title}</span>
                            {item.id === 'releases' && pendingCount > 0 && (
                                <b className="nav-count">{pendingCount}</b>
                            )}
                            {!(item.id === 'releases' && pendingCount > 0) &&
                                (tab === item.id ||
                                    (item.id === 'releases' &&
                                        [
                                            'pending',
                                            'releases',
                                            'changes',
                                            'packages',
                                        ].includes(tab))) && (
                                    <Icon
                                        name="external"
                                        className="nav-current"
                                    />
                                )}
                        </button>
                    ))}
                </nav>
                <a
                    className="sidebar-docs text"
                    href="/docs"
                    target="_blank"
                    rel="noreferrer"
                >
                    {t('API 文档 ')}
                    <Icon name="external" />
                </a>
                <div className="sidebar-bottom">
                    <LanguageSwitcher />
                    <button
                        className="text"
                        onClick={() => {
                            setAdviceCode('');
                            setCountry('');
                            setPreview('');
                            refreshSequence.current++;
                            setToken('');
                            setAuthenticated(false);
                            setError('');
                            setNotice('');
                            setEditor(null);
                            setConflictVersion(null);
                        }}
                    >
                        {t('退出连接 ')}
                        <Icon name="external" />
                    </button>
                </div>
            </aside>
            <main className="workspace">
                <section className="page-heading">
                    <div>
                        <h1>
                            {active.title}
                            <span className="heading-dot">.</span>
                        </h1>
                    </div>
                    <div className="sync-actions">
                        {tab === 'sync' && (
                            <button onClick={openSchedule} disabled={busy}>
                                <Icon name="settings" />
                                {t(' 定时设置')}
                            </button>
                        )}
                        <button
                            disabled={busy}
                            onClick={() =>
                                action(async () => {
                                    await refresh();
                                    setAccessRevision((value) => value + 1);
                                    if (tab === 'releases')
                                        await loadReleaseHistory();
                                    if (tab === 'regions') await loadRegions();
                                    if (tab === 'changes') await loadChanges();
                                }, '已刷新')
                            }
                        >
                            <Icon name="refresh" />
                            {t(' 刷新数据')}
                        </button>
                    </div>
                </section>
                {error && (
                    <div role="alert" className="error banner">
                        {t(error)}
                        <button className="text" onClick={() => setError('')}>
                            {t('关闭')}
                        </button>
                    </div>
                )}
                {notice && (
                    <div role="status" className="notice banner">
                        {t(notice)}
                    </div>
                )}
                {outcome && (
                    <div role="status" className="notice banner">
                        {t(outcome)}{' '}
                        <button
                            className="text"
                            onClick={() => navigate('releases')}
                        >
                            {t('发布历史')} →
                        </button>
                    </div>
                )}
                {['pending', 'releases', 'changes', 'packages'].includes(
                    tab,
                ) && (
                    <nav
                        className="review-tabs"
                        role="tablist"
                        aria-label={t('变更与发布')}
                    >
                        {historyTabs.map(([id, label], index) => (
                            <button
                                key={id}
                                id={`history-tab-${id}`}
                                type="button"
                                role="tab"
                                aria-selected={tab === id}
                                aria-controls={`history-panel-${id}`}
                                tabIndex={tab === id ? 0 : -1}
                                onClick={() => navigate(id)}
                                onKeyDown={(event) => {
                                    if (
                                        ![
                                            'ArrowLeft',
                                            'ArrowRight',
                                            'Home',
                                            'End',
                                        ].includes(event.key)
                                    )
                                        return;
                                    event.preventDefault();
                                    const n = historyTabs.length;
                                    const next =
                                        historyTabs[
                                            event.key === 'Home'
                                                ? 0
                                                : event.key === 'End'
                                                  ? n - 1
                                                  : (index +
                                                        (event.key ===
                                                        'ArrowRight'
                                                            ? 1
                                                            : n - 1)) %
                                                    n
                                        ][0];
                                    navigate(next);
                                    document
                                        .getElementById(`history-tab-${next}`)
                                        ?.focus();
                                }}
                            >
                                {t(label)}
                            </button>
                        ))}
                    </nav>
                )}
                {tab === 'pending' && (
                    <div
                        role="tabpanel"
                        id="history-panel-pending"
                        aria-labelledby="history-tab-pending"
                    >
                        {hasLegacyChanges && (
                            <div className="review-callout">
                                <div>
                                    <strong>
                                        {t('发现历史已生效、尚未归档的修改')}
                                    </strong>
                                    <p>
                                        {t(
                                            '这些修改已经在正式数据中；归档只补齐版本记录，不会重复修改数据。',
                                        )}
                                    </p>
                                </div>
                                <button
                                    disabled={busy}
                                    onClick={() =>
                                        mutate(
                                            '/version/reviews/archive-legacy',
                                            {},
                                            '历史修改已归档',
                                        )
                                    }
                                >
                                    {t('归档历史修改')}
                                </button>
                            </div>
                        )}
                        <PublishBatch
                            reviews={queue.reviews}
                            api={api}
                            refresh={refresh}
                        />
                        <ReviewQueue
                            busy={busy}
                            prepareChina={(version) =>
                                action(async () => {
                                    await api('/version/prefer-remote', {
                                        version,
                                    });
                                    await refresh();
                                }, '已按官方编号生成预览，确认发布后生效')
                            }
                            retain={(code) =>
                                action(async () => {
                                    const pending = await api(
                                        '/version/overseas/pending?country=' +
                                            code,
                                    );
                                    if (
                                        !confirm(
                                            t(
                                                '保持 {0} 的全部 {1} 项现状？来源变化时会重新核对。',
                                                code,
                                                pending.count,
                                            ),
                                        )
                                    )
                                        return;
                                    await api('/version/overseas/retain', {
                                        country: code,
                                        hash: pending.hash,
                                    });
                                    await refresh();
                                }, '')
                            }
                            queue={queue}
                            preview={setPreview}
                            resolve={(job) =>
                                job.country_code
                                    ? openOverseas(job.country_code)
                                    : setConflictVersion(job.version)
                            }
                            sync={() => navigate('sync')}
                            edit={() => navigate('regions')}
                        />
                    </div>
                )}
                {(tab === 'sync' || tab === 'regions') && pendingCount > 0 && (
                    <section className="next-action">
                        <div>
                            <h2>{t('{0} 个批次待处理', pendingCount)}</h2>
                            <span>
                                {t(
                                    '待发布 {0} · 待核对 {1}',
                                    queue.reviews.length,
                                    queue.conflicts.length,
                                )}
                                {hasLegacyChanges && t(' · 待归档')}
                            </span>
                        </div>
                        <button
                            className="primary"
                            onClick={() => navigate('pending')}
                        >
                            {t('查看变更与发布')} <Icon name="arrow" />
                        </button>
                    </section>
                )}
                {tab === 'sync' && (
                    <>
                        <div className="library-line">
                            <strong>
                                {t('已收录地区')}{' '}
                                {Number(
                                    status.fullSync?.regions || 0,
                                ).toLocaleString(locale)}
                            </strong>
                            <button
                                className="text"
                                onClick={() => navigate('packages')}
                            >
                                {t('数据包')}{' '}
                                {edition?.installed || t('尚未导入')}{' '}
                                <Icon name="arrow" />
                            </button>
                        </div>
                        <nav className="sync-tabs" aria-label={t('同步方式')}>
                            {[
                                {
                                    id: 'packages',
                                    title: t('数据包'),
                                    icon: 'grid',
                                    detail:
                                        edition?.installed ||
                                        edition?.latest?.version ||
                                        t('尚未导入'),
                                },
                                {
                                    id: 'china',
                                    title: t('中国区划'),
                                    icon: 'list',
                                    detail: `${t('民政部')} · ${current?.version || '—'}`,
                                },
                                {
                                    id: 'overseas',
                                    title: t('海外区划'),
                                    icon: 'globe',
                                    detail: `GeoNames · ${overseasVersion?.version || '—'}`,
                                },
                            ].map(({ id, title, icon, detail }) => (
                                <button
                                    key={id}
                                    disabled={id !== 'packages' && initializing}
                                    aria-pressed={syncView === id}
                                    onClick={() => setSyncView(id)}
                                >
                                    <Icon name={icon as IconName} />
                                    <span>
                                        {title}
                                        {sourceStatus(id) && (
                                            <em>{sourceStatus(id)}</em>
                                        )}
                                        <small>{detail}</small>
                                    </span>
                                </button>
                            ))}
                        </nav>
                        {syncView !== 'packages' && (
                            <p className="sync-path">
                                {t('检查更新 → 核对差异 → 确认发布')}
                            </p>
                        )}
                    </>
                )}
                {(tab === 'packages' ||
                    (tab === 'sync' && syncView === 'packages')) && (
                    <div
                        id="history-panel-packages"
                        role={tab === 'packages' ? 'tabpanel' : undefined}
                    >
                        <EditionPanel
                            edition={edition}
                            empty={!!status.fullSync?.empty}
                            api={api}
                            refresh={refresh}
                            manage={tab === 'packages'}
                            open={() => {
                                setSyncView('packages');
                                navigate(
                                    tab === 'packages' ? 'sync' : 'packages',
                                );
                            }}
                        />
                    </div>
                )}
                {tab === 'settings' && (
                    <SettingsPanel key={accessRevision} api={api} />
                )}
                {(tab === 'keys' || tab === 'usage') && (
                    <ApiAccessPanel
                        key={tab}
                        mode={tab}
                        api={api}
                        revision={accessRevision}
                    />
                )}
                {tab === 'regions' && (
                    <section className="panel">
                        <div className="panel-toolbar">
                            <div className="breadcrumbs">
                                <button
                                    className="text"
                                    onClick={() => {
                                        setTrail([]);
                                        setFilter('');
                                    }}
                                >
                                    {t('世界')}
                                </button>
                                {trail.map((r, i) => (
                                    <span key={r.id}>
                                        {' '}
                                        /{' '}
                                        <button
                                            className="text"
                                            onClick={() => {
                                                setTrail(trail.slice(0, i + 1));
                                                setFilter('');
                                            }}
                                        >
                                            {r.name_cn || r.name_en}
                                        </button>
                                    </span>
                                ))}
                            </div>
                            <div className="tools">
                                <input
                                    aria-label={t('筛选已加载节点')}
                                    placeholder={t('筛选已加载的名称或代码…')}
                                    value={filter}
                                    onChange={(e) => setFilter(e.target.value)}
                                />
                                <button
                                    className="primary"
                                    disabled={!canEdit || busy}
                                    onClick={() =>
                                        setEditor({
                                            parent_id: parent.id,
                                            level_type:
                                                parent.level_type < 300
                                                    ? 310
                                                    : parent.level_type < 500
                                                      ? 510
                                                      : parent.level_type < 600
                                                        ? 610
                                                        : parent.level_type <
                                                            700
                                                          ? 710
                                                          : 810,
                                            code: '',
                                            name_cn: '',
                                        })
                                    }
                                >
                                    <Icon name="plus" />
                                    {t(' 新增区划')}
                                </button>
                            </div>
                        </div>
                        <div className="table-scroll">
                            <table>
                                <thead>
                                    <tr>
                                        <th>{t('区划名称')}</th>
                                        <th>{t('行政代码')}</th>
                                        <th>{t('层级')}</th>
                                        <th>{t('内部 ID')}</th>
                                        <th>{t('操作')}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {regions.records
                                        .filter((r) =>
                                            [r.name_cn, r.name_en, r.code].some(
                                                (v) =>
                                                    String(v || '')
                                                        .toLowerCase()
                                                        .includes(
                                                            filter.toLowerCase(),
                                                        ),
                                            ),
                                        )
                                        .map((r) => (
                                            <tr key={r.id}>
                                                <td>
                                                    <button
                                                        className="node-link"
                                                        onClick={() => {
                                                            setTrail([
                                                                ...trail,
                                                                r,
                                                            ]);
                                                            setFilter('');
                                                        }}
                                                    >
                                                        <RegionLogo
                                                            logo={r.logo}
                                                        />
                                                        <span>
                                                            {r.name_cn ||
                                                                r.name_en ||
                                                                t('未命名')}
                                                            <small>
                                                                {r.name_en ||
                                                                    (r.has_children
                                                                        ? t(
                                                                              '查看下级区划',
                                                                          )
                                                                        : t(
                                                                              '暂无下级区划',
                                                                          ))}
                                                            </small>
                                                        </span>
                                                        <span className="arrow">
                                                            <Icon name="arrow" />
                                                        </span>
                                                    </button>
                                                </td>
                                                <td className="mono">
                                                    {r.code}
                                                </td>
                                                <td>
                                                    <span className="level">
                                                        {t(
                                                            levels[
                                                                r.level_type
                                                            ] ||
                                                                String(
                                                                    r.level_type,
                                                                ),
                                                        )}
                                                    </span>
                                                </td>
                                                <td className="muted mono">
                                                    {r.id}
                                                </td>
                                                <td>
                                                    <button
                                                        className="text region-settings-button"
                                                        disabled={busy}
                                                        onClick={() => {
                                                            setError('');
                                                            void action(
                                                                async () => {
                                                                    const draft =
                                                                        await api(
                                                                            `/version/reviews/node?id=${r.id}`,
                                                                        );
                                                                    setEditor({
                                                                        ...r,
                                                                        ...draft.fields,
                                                                        pending_fingerprint:
                                                                            draft.pending_fingerprint,
                                                                    });
                                                                },
                                                                '',
                                                            );
                                                        }}
                                                    >
                                                        <Icon name="settings" />{' '}
                                                        {t('设置')}
                                                    </button>
                                                </td>
                                            </tr>
                                        ))}
                                </tbody>
                            </table>
                        </div>
                        {!regions.records.length && (
                            <div className="empty">
                                {loading
                                    ? t('正在读取区划数据…')
                                    : t('当前层级暂无区划数据')}
                            </div>
                        )}
                        <footer className="panel-footer">
                            <span>
                                {t(
                                    '已加载 {0} 个节点 · 仅中国区划支持编辑',
                                    regions.records.length,
                                )}
                            </span>
                            {regions.has_more && (
                                <button
                                    disabled={loading || busy}
                                    onClick={() =>
                                        action(
                                            () =>
                                                loadRegions(
                                                    regions.next_after_id!,
                                                ),
                                            '',
                                        )
                                    }
                                >
                                    {loading ? t('加载中…') : t('加载更多')}{' '}
                                    {!loading && <Icon name="down" />}
                                </button>
                            )}
                        </footer>
                    </section>
                )}
                {tab === 'sync' && syncView === 'china' && (
                    <div className="sync-content">
                        <section className="sync-intro">
                            <div>
                                <h2>{t('中国区划同步')}</h2>
                                <button
                                    className="schedule schedule-link"
                                    onClick={openSchedule}
                                    title={t('修改同步定时设置')}
                                >
                                    <Icon name="clock" />
                                    <span>
                                        {chinaRunning
                                            ? t(
                                                  '已检查 {0} / {1}',
                                                  chinaJob.completed,
                                                  chinaJob.total,
                                              )
                                            : t(
                                                  '下次同步：{0}',
                                                  nextSyncText('china'),
                                              )}
                                    </span>
                                </button>
                            </div>
                            <div className="sync-actions">
                                <button
                                    className="primary"
                                    disabled={
                                        busy ||
                                        chinaRunning ||
                                        !!chinaSyncHint ||
                                        initializing
                                    }
                                    aria-describedby={
                                        chinaSyncHint
                                            ? 'china-sync-blocked'
                                            : undefined
                                    }
                                    title={
                                        chinaSyncHint
                                            ? chinaSyncHint
                                            : undefined
                                    }
                                    onClick={() =>
                                        mutate(
                                            '/version',
                                            { immediate: true },
                                            '已提交立即同步请求，进度每10秒刷新',
                                        )
                                    }
                                >
                                    {chinaRunning
                                        ? t('同步中')
                                        : chinaJob?.status === 'failed'
                                          ? t('重试')
                                          : t('检查更新')}
                                </button>
                            </div>
                        </section>
                        {chinaSyncHint && (
                            <p
                                id="china-sync-blocked"
                                className="footnote"
                                role="status"
                            >
                                {chinaSyncHint}
                            </p>
                        )}
                        <section className="panel">
                            <div className="panel-title">
                                <h2>{t('同步任务')}</h2>
                                <span className="muted">
                                    {t('最近 10 个批次 · 自动刷新')}
                                </span>
                            </div>
                            {queue.china.length ? (
                                [...queue.china]
                                    .sort(
                                        (a: Row, b: Row) =>
                                            syncOrder(a.status) -
                                            syncOrder(b.status),
                                    )
                                    .map((job: Row) => {
                                        const summary = parseSummary(
                                            job.summary,
                                        );
                                        return (
                                            <details
                                                className="job overseas-job"
                                                key={job.version}
                                                open={[
                                                    'failed',
                                                    'fetching',
                                                ].includes(job.status)}
                                            >
                                                <summary>
                                                    <div className="job-title">
                                                        <strong>
                                                            {t('中国区划')} ·{' '}
                                                            {job.version}
                                                        </strong>
                                                        <SyncStatus
                                                            status={job.status}
                                                        />
                                                        <span>
                                                            {t(
                                                                '来源年版 {0}',
                                                                job.source_year,
                                                            )}
                                                        </span>
                                                    </div>
                                                    <span>
                                                        {t('详情与操作')}
                                                    </span>
                                                </summary>
                                                <div className="overseas-job-body">
                                                    <p>
                                                        {t('最近检查')}：
                                                        {date(job.updated_at)} ·{' '}
                                                        {job.status === 'ready'
                                                            ? t(
                                                                  '修改尚未生效，请预览并发布',
                                                              )
                                                            : job.status ===
                                                                'completed'
                                                              ? t(
                                                                    '本次检查已完成',
                                                                )
                                                              : t(
                                                                    '待处理 {0} 项',
                                                                    summary.pending ||
                                                                        0,
                                                                )}
                                                    </p>
                                                    {job.status ===
                                                        'fetching' && (
                                                        <progress
                                                            max={Math.max(
                                                                job.total || 0,
                                                                1,
                                                            )}
                                                            value={
                                                                job.completed ||
                                                                0
                                                            }
                                                            aria-label={t(
                                                                '抓取进度',
                                                            )}
                                                        />
                                                    )}
                                                    <div className="tools">
                                                        {job.status ===
                                                            'conflicts' && (
                                                            <button
                                                                onClick={() =>
                                                                    showConflicts(
                                                                        job.version,
                                                                    )
                                                                }
                                                            >
                                                                {t(
                                                                    '处理 {0} 项冲突',
                                                                    summary.pending ||
                                                                        0,
                                                                )}
                                                            </button>
                                                        )}
                                                        {job.status ===
                                                            'ready' && (
                                                            <>
                                                                <button
                                                                    className="primary"
                                                                    onClick={() =>
                                                                        setPreview(
                                                                            `mca:${job.version}`,
                                                                        )
                                                                    }
                                                                >
                                                                    {t(
                                                                        '预览并发布',
                                                                    )}
                                                                </button>
                                                                <button
                                                                    onClick={() =>
                                                                        showConflicts(
                                                                            job.version,
                                                                        )
                                                                    }
                                                                >
                                                                    {t(
                                                                        '查看已决定项目',
                                                                    )}
                                                                </button>
                                                            </>
                                                        )}
                                                        {summary.published_version && (
                                                            <span>
                                                                {t(
                                                                    '最近发布 {0}',
                                                                    String(
                                                                        summary.published_version,
                                                                    ),
                                                                )}
                                                            </span>
                                                        )}
                                                    </div>
                                                    {job.last_error && (
                                                        <p className="error">
                                                            {t(job.last_error)}
                                                        </p>
                                                    )}
                                                    <details>
                                                        <summary>
                                                            {t('来源数据详情')}
                                                        </summary>
                                                        <pre>
                                                            {JSON.stringify(
                                                                summary,
                                                                null,
                                                                2,
                                                            )}
                                                        </pre>
                                                    </details>
                                                </div>
                                            </details>
                                        );
                                    })
                            ) : (
                                <div className="empty">
                                    {current
                                        ? t(
                                              '已安装中国数据版本，暂无本地同步任务记录。',
                                          )
                                        : t(
                                              '尚无同步任务，点击上方按钮开始检查。',
                                          )}
                                </div>
                            )}
                        </section>
                    </div>
                )}
                {tab === 'sync' && syncView === 'overseas' && (
                    <OverseasSyncPanel
                        data={status.overseas}
                        nextSync={
                            status.overseas?.running && activeCountry
                                ? t(
                                      '正在检查 {0}',
                                      countryName(locale, activeCountry),
                                  )
                                : t('下次同步：{0}', nextSyncText('overseas'))
                        }
                        preview={setPreview}
                        resolve={openOverseas}
                        history={() => navigate('releases')}
                        openSchedule={openSchedule}
                        api={api}
                        refresh={refresh}
                    />
                )}
                {tab === 'releases' && (
                    <section
                        className="panel"
                        role="tabpanel"
                        id="history-panel-releases"
                        aria-labelledby="history-tab-releases"
                    >
                        <div className="panel-title">
                            <div className="release-heading">
                                <h2>{t('版本时间线')}</h2>
                                <div className="release-legend">
                                    <span>
                                        <i className="release-dot release-china" />
                                        {t('中国')}
                                    </span>
                                    <span>
                                        <i className="release-dot release-overseas" />
                                        {t('海外')}
                                    </span>
                                    <span>
                                        <i className="release-dot release-both" />
                                        {t('中国与海外')}
                                    </span>
                                </div>
                            </div>
                            <span className="muted">
                                {t(
                                    '已显示 {0} 个版本',
                                    timelineReleases.length,
                                )}
                            </span>
                        </div>
                        {timelineReleases.length ? (
                            timelineReleases.map((global) => {
                                const isCurrent =
                                    Number(status.global_version?.version) ===
                                    Number(global.version);
                                const versionRows = global.versions;
                                const scopes = new Set(
                                    versionRows.map((change: Row) =>
                                        Number(change.scope),
                                    ),
                                );
                                const color =
                                    scopes.size > 1
                                        ? 'release-both'
                                        : scopes.has(3)
                                          ? 'release-overseas'
                                          : 'release-china';
                                return (
                                    <article
                                        className={`release ${color}`}
                                        key={global.version}
                                    >
                                        <div className="release-current">
                                            {isCurrent && (
                                                <span className="badge applied">
                                                    {t('当前版本')}
                                                </span>
                                            )}
                                            <strong className="mono release-number">
                                                {global.release_version ||
                                                    t('初始版本')}
                                            </strong>
                                            {global.status ===
                                                'rolled_back' && (
                                                <span className="badge rolled_back">
                                                    {t('已撤销')}
                                                </span>
                                            )}
                                        </div>
                                        <div
                                            className="release-graph"
                                            aria-hidden="true"
                                        >
                                            <span className="release-mark" />
                                        </div>
                                        <div className="release-content">
                                            {versionRows.map((change: Row) => {
                                                const release = change.release;
                                                const canRollback =
                                                    release?.status ===
                                                        'applied' &&
                                                    currentVersion(
                                                        Number(change.scope),
                                                    ) ===
                                                        Number(release.version);
                                                const canApply =
                                                    release?.status ===
                                                        'rolled_back' &&
                                                    currentVersion(
                                                        Number(change.scope),
                                                    ) ===
                                                        Number(
                                                            release.parent_version ||
                                                                0,
                                                        );
                                                return (
                                                    <div
                                                        className={`release-body ${Number(change.scope) === 3 ? 'release-overseas' : 'release-china'}`}
                                                        key={change.scope}
                                                        role="group"
                                                        aria-label={
                                                            Number(
                                                                change.scope,
                                                            ) === 3
                                                                ? t(
                                                                      '海外子版本',
                                                                  )
                                                                : t(
                                                                      '中国子版本',
                                                                  )
                                                        }
                                                    >
                                                        <strong className="mono release-subversion">
                                                            {change.version ||
                                                                '—'}
                                                        </strong>
                                                        <h3
                                                            title={releaseTitle(
                                                                change.title,
                                                            )}
                                                        >
                                                            {change.action ===
                                                            'initial'
                                                                ? t('初始版本')
                                                                : releaseTitle(
                                                                      change.title,
                                                                  ) ||
                                                                  t(
                                                                      change.action ===
                                                                          'carried'
                                                                          ? '沿用版本'
                                                                          : '数据更新',
                                                                  )}
                                                        </h3>
                                                        {change.release_version &&
                                                            release?.source !==
                                                                'edition' && (
                                                                <div className="tools">
                                                                    <button
                                                                        onClick={() => {
                                                                            setUnassigned(
                                                                                false,
                                                                            );
                                                                            setReleaseFilter(
                                                                                String(
                                                                                    change.release_version,
                                                                                ),
                                                                            );
                                                                            setTab(
                                                                                'changes',
                                                                            );
                                                                        }}
                                                                    >
                                                                        {t(
                                                                            '查看修改',
                                                                        )}
                                                                    </button>
                                                                    {canRollback && (
                                                                        <button
                                                                            className="danger"
                                                                            disabled={
                                                                                busy
                                                                            }
                                                                            onClick={() => {
                                                                                setReleaseActionError(
                                                                                    '',
                                                                                );
                                                                                setReleaseAction(
                                                                                    {
                                                                                        version:
                                                                                            release.version,
                                                                                        action: 'rollback',
                                                                                    },
                                                                                );
                                                                            }}
                                                                        >
                                                                            {t(
                                                                                '回退版本',
                                                                            )}
                                                                        </button>
                                                                    )}
                                                                    {canApply && (
                                                                        <button
                                                                            disabled={
                                                                                busy
                                                                            }
                                                                            onClick={() => {
                                                                                setReleaseActionError(
                                                                                    '',
                                                                                );
                                                                                setReleaseAction(
                                                                                    {
                                                                                        version:
                                                                                            release.version,
                                                                                        action: 'apply',
                                                                                    },
                                                                                );
                                                                            }}
                                                                        >
                                                                            {t(
                                                                                '重新应用',
                                                                            )}
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                        <time className="muted release-time">
                                            {date(global.created_at)}
                                        </time>
                                    </article>
                                );
                            })
                        ) : (
                            <div className="empty">
                                {releasesLoading
                                    ? t('加载中…')
                                    : t('暂无发布记录。')}
                            </div>
                        )}
                        {releasesMore && (
                            <button
                                className="release-load-more"
                                disabled={releasesLoading}
                                onClick={() =>
                                    void loadReleaseHistory(
                                        Number(
                                            releaseHistory.at(-1)?.version || 0,
                                        ),
                                    ).catch((e) => setError(e.message))
                                }
                            >
                                {releasesLoading ? t('加载中…') : t('加载更多')}
                            </button>
                        )}
                    </section>
                )}
                {tab === 'changes' && (
                    <section
                        className="panel version-log-panel"
                        role="tabpanel"
                        id="history-panel-changes"
                        aria-labelledby="history-tab-changes"
                    >
                        <div className="panel-toolbar">
                            <div className="tools">
                                <label className="inline">
                                    <input
                                        type="checkbox"
                                        checked={unassigned}
                                        onChange={(e) => {
                                            setUnassigned(e.target.checked);
                                            setReleaseFilter('');
                                        }}
                                    />
                                    {t('仅未归档修改')}
                                </label>
                                <div className="version-filter">
                                    <VersionSelect
                                        value={releaseFilter}
                                        releases={publishedReleases}
                                        invalid={invalidReleaseFilter}
                                        onChange={(value) => {
                                            setReleaseFilter(value);
                                            setUnassigned(false);
                                        }}
                                    />
                                    {releaseFilter && (
                                        <button
                                            type="button"
                                            onClick={() => setReleaseFilter('')}
                                        >
                                            {t('全部版本')}
                                        </button>
                                    )}
                                    {invalidReleaseFilter && (
                                        <span
                                            id="release-filter-error"
                                            role="alert"
                                        >
                                            {t('请输入有效的正整数版本号')}
                                        </span>
                                    )}
                                </div>
                            </div>
                        </div>
                        {changes.records.length ? (
                            changes.records.map((change) => (
                                <details className="change" key={change.id}>
                                    <summary>
                                        <span>
                                            <span className="change-heading">
                                                <strong>
                                                    {change.display_name}
                                                    {change.country
                                                        ? ` / ${countryName(locale, change.country)}`
                                                        : ''}
                                                </strong>
                                                <Badge
                                                    value={
                                                        change.operation_type
                                                    }
                                                />
                                                {change.source !== 'overseas' &&
                                                    change.reason && (
                                                        <span className="muted">
                                                            {change.reason}
                                                        </span>
                                                    )}
                                            </span>
                                            <small>
                                                {date(change.created_at)}
                                            </small>
                                        </span>
                                        <span className="change-meta">
                                            <span className="muted mono">
                                                {change.release_version ||
                                                    t('未归档')}
                                            </span>
                                            <Icon
                                                name="caretDown"
                                                className="change-chevron"
                                            />
                                        </span>
                                    </summary>
                                    <FieldDiff
                                        before={change.before_data}
                                        after={change.after_data}
                                    />
                                    <p className="footnote">
                                        {t('操作 ID：{0}', change.operation_id)}
                                    </p>
                                </details>
                            ))
                        ) : (
                            <div className="empty">
                                {t('当前条件下暂无修改记录。')}
                            </div>
                        )}
                        <footer className="panel-footer">
                            <span>
                                {t('已加载 {0} 条日志', changes.records.length)}
                            </span>
                            {changes.has_more && (
                                <button
                                    disabled={busy}
                                    onClick={() =>
                                        action(
                                            () =>
                                                loadChanges(
                                                    changes.next_after_id!,
                                                ),
                                            '',
                                        )
                                    }
                                >
                                    {t('加载更多 ')}
                                    <Icon name="down" />
                                </button>
                            )}
                        </footer>
                    </section>
                )}
                <footer className="workspace-footer">
                    <RepositoryLink />
                </footer>
            </main>
            {releaseAction && (
                <Modal
                    busy={busy}
                    close={() => setReleaseAction(null)}
                    label="release-action-heading"
                >
                    <div className="panel-title">
                        <h2 id="release-action-heading">
                            {t(
                                releaseAction.action === 'apply'
                                    ? '重新应用'
                                    : '回退版本',
                            )}
                        </h2>
                        <button
                            disabled={busy}
                            onClick={() => setReleaseAction(null)}
                        >
                            {t('关闭')}
                        </button>
                    </div>
                    <p>
                        {t(
                            releaseAction.action === 'apply'
                                ? '重新应用版本 {0}？'
                                : '回退当前版本 {0}，恢复其修改前数据？',
                            String(releaseAction.version),
                        )}
                    </p>
                    <p className="muted">
                        {t(
                            releaseAction.action === 'apply'
                                ? '将重新应用此版本的修改，更新当前正式数据。'
                                : '将撤销此版本的修改，恢复至应用前的数据。',
                        )}
                    </p>
                    {releaseActionError && (
                        <p className="error" role="alert">
                            {t(releaseActionError)}
                        </p>
                    )}
                    <div className="tools">
                        <button
                            disabled={busy}
                            onClick={() => setReleaseAction(null)}
                        >
                            {t('取消')}
                        </button>
                        <button
                            className={
                                releaseAction.action === 'apply'
                                    ? 'primary'
                                    : 'danger'
                            }
                            disabled={busy}
                            onClick={async () => {
                                setBusy(true);
                                setReleaseActionError('');
                                setError('');
                                setNotice('');
                                try {
                                    await api(
                                        `/version/releases/${releaseAction.action}`,
                                        { version: releaseAction.version },
                                    );
                                } catch (error: any) {
                                    setReleaseActionError(error.message);
                                    setBusy(false);
                                    return;
                                }
                                setReleaseAction(null);
                                setNotice(
                                    releaseAction.action === 'apply'
                                        ? '版本已重新应用'
                                        : '版本已回退',
                                );
                                try {
                                    await refresh();
                                    await loadReleaseHistory();
                                } catch (error: any) {
                                    setError(error.message);
                                } finally {
                                    setBusy(false);
                                }
                            }}
                        >
                            {busy
                                ? t('处理中…')
                                : t(
                                      releaseAction.action === 'apply'
                                          ? '确认重新应用'
                                          : '确认回退',
                                  )}
                        </button>
                    </div>
                </Modal>
            )}
            {scheduleDraft && (
                <Modal
                    busy={busy}
                    close={() => setScheduleDraft(null)}
                    label="schedule-heading"
                >
                    <form
                        onSubmit={async (event) => {
                            event.preventDefault();
                            setBusy(true);
                            setScheduleError('');
                            try {
                                const schedule = await api(
                                    '/version/schedule',
                                    scheduleDraft,
                                );
                                setStatus((previous) => ({
                                    ...previous,
                                    schedule,
                                }));
                                await refresh();
                                setScheduleDraft(null);
                                setNotice('定时设置已保存');
                            } catch (error: any) {
                                setScheduleError(error.message);
                            } finally {
                                setBusy(false);
                            }
                        }}
                    >
                        <div className="panel-title">
                            <h2 id="schedule-heading">{t('同步定时设置')}</h2>
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => setScheduleDraft(null)}
                            >
                                {t('关闭')}
                            </button>
                        </div>
                        <p className="muted">
                            {t('按北京时间执行，保存后自动生效。')}
                        </p>
                        <fieldset disabled={busy}>
                            <ScheduleFields
                                value={scheduleDraft}
                                onChange={setScheduleDraft}
                            />
                        </fieldset>
                        {scheduleError && (
                            <p className="error" role="alert">
                                {t(scheduleError)}
                            </p>
                        )}
                        <button
                            className="primary"
                            disabled={busy}
                            type="submit"
                        >
                            {busy ? t('保存中…') : t('保存设置')}
                        </button>
                    </form>
                </Modal>
            )}
            {editor && (
                <Editor
                    row={editor}
                    editable={true}
                    structureEditable={true}
                    parentEditable={!editor.id || editor.level_type >= 210}
                    parentTrail={trail}
                    api={api}
                    busy={busy}
                    error={t(error)}
                    close={() => setEditor(null)}
                    save={async (body, logo, previewAfter) => {
                        await action(
                            async () => {
                                let saved: Row | undefined;
                                if (body)
                                    saved = await api('/version/changes', {
                                        ...(body as Row),
                                        ...(editor.id
                                            ? {
                                                  draft_fingerprint:
                                                      editor.pending_fingerprint ??
                                                      null,
                                              }
                                            : {}),
                                    });
                                if (editor.id && logo !== undefined)
                                    await api('/version/regions/logo', {
                                        id: editor.id,
                                        logo,
                                    });
                                setEditor(null);
                                await Promise.all([loadRegions(), refresh()]);
                                if (previewAfter && saved?.review?.id) {
                                    navigate('pending');
                                    setPreview(saved.review.id);
                                }
                            },
                            body
                                ? previewAfter
                                    ? ''
                                    : '已保存到「变更与发布」，确认发布后生效。'
                                : '展示设置已生效',
                        );
                    }}
                />
            )}
            {conflictVersion && (
                <ConflictWorkspace
                    source="mca"
                    scope={String(conflictVersion)}
                    title={t('中国区划同步')}
                    api={api}
                    refresh={refresh}
                    close={() => setConflictVersion(null)}
                    onPreview={(id) => {
                        setConflictVersion(null);
                        setPreview(id);
                    }}
                />
            )}
            {adviceJob && (
                <OverseasAdvice
                    job={adviceJob}
                    api={api}
                    refresh={refresh}
                    close={() => setAdviceCode('')}
                    conflicts={() => {
                        setCountry(adviceCode);
                        setAdviceCode('');
                    }}
                    preview={() => {
                        setPreview(`overseas:${adviceCode}`);
                        setAdviceCode('');
                    }}
                />
            )}
            {country && (
                <ConflictWorkspace
                    source="overseas"
                    onAdvice={
                        queue.jobs.some(
                            (j) =>
                                j.country_code === country &&
                                j.status === 'suggestions',
                        )
                            ? () => {
                                  setCountry('');
                                  setAdviceCode(country);
                              }
                            : undefined
                    }
                    scope={country}
                    title={
                        countryName(
                            locale,
                            queue.jobs.find((j) => j.country_code === country),
                        ) || country
                    }
                    api={api}
                    refresh={refresh}
                    close={() => setCountry('')}
                    onPreview={(id) => {
                        setCountry('');
                        setPreview(id);
                    }}
                />
            )}
            {preview && (
                <ReviewPreview
                    id={preview}
                    api={api}
                    refresh={refresh}
                    close={() => setPreview('')}
                    onFinish={(message) => {
                        setPreview('');
                        navigate('pending');
                        setOutcome(message);
                        requestAnimationFrame(() => window.scrollTo(0, 0));
                    }}
                />
            )}
        </div>
    );
}

function ParentPicker({
    rowId,
    initialTrail,
    api,
    busy,
    onSelect,
}: {
    rowId?: number;
    initialTrail: Row[];
    api: (path: string) => Promise<Page>;
    busy: boolean;
    onSelect: (id: number | undefined) => void;
}) {
    const { t } = useI18n();
    const [path, setPath] = useState(initialTrail);
    const [page, setPage] = useState<Page>(empty);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const request = useRef(0);
    const parentId = path.at(-1)?.id;
    const load = useCallback(
        async (after = 0) => {
            const id = ++request.current;
            setLoading(true);
            setError('');
            try {
                const query = new URLSearchParams({
                    size: '100',
                    after_id: String(after),
                });
                if (parentId) query.set('parent_id', String(parentId));
                const data = await api(`/version/regions?${query}`);
                if (id === request.current)
                    setPage((previous) => ({
                        ...data,
                        records: [
                            ...(after ? previous.records : []),
                            ...data.records.filter((row) => row.id !== rowId),
                        ],
                    }));
            } catch (e: any) {
                if (id === request.current) setError(e.message);
            } finally {
                if (id === request.current) setLoading(false);
            }
        },
        [api, parentId, rowId],
    );
    useEffect(() => {
        setPage(empty);
        void load();
        return () => {
            request.current++;
        };
    }, [load]);
    function select(next: Row[]) {
        setPath(next);
        setPage(empty);
        onSelect(next.at(-1)?.id);
    }
    return (
        <div className="parent-picker">
            <label>
                {t('父节点')}
                <select
                    aria-label={t('选择下级区划作为父节点')}
                    value=""
                    disabled={
                        busy || loading || !!error || !page.records.length
                    }
                    onChange={(event) => {
                        const selected = page.records.find(
                            (row) => String(row.id) === event.target.value,
                        );
                        if (selected) select([...path, selected]);
                    }}
                >
                    <option value="">
                        {loading
                            ? t('加载中…')
                            : page.records.length
                              ? t('选择区划，可继续选择下级')
                              : t('没有可选的下级区划')}
                    </option>
                    {page.records.map((row) => (
                        <option key={row.id} value={row.id}>
                            {row.name_cn || row.name_en} · {row.code}
                        </option>
                    ))}
                </select>
            </label>
            <div className="parent-path" aria-label={t('当前父节点路径')}>
                <button
                    type="button"
                    className="text"
                    disabled={busy}
                    onClick={() => select([])}
                >
                    {t('重新选择')}
                </button>
                {path.map((row, index) => (
                    <span key={row.id}>
                        {' '}
                        /{' '}
                        <button
                            type="button"
                            className="text"
                            disabled={busy}
                            onClick={() => select(path.slice(0, index + 1))}
                        >
                            {row.name_cn || row.name_en}
                        </button>
                    </span>
                ))}
            </div>
            <p className="muted">
                {parentId
                    ? t(
                          '当前父节点：{0}。可点击路径返回上级重选。',
                          path.at(-1)?.name_cn || path.at(-1)?.name_en,
                      )
                    : t('请逐级选择父节点。')}
            </p>
            {page.has_more && (
                <button
                    type="button"
                    disabled={busy || loading}
                    onClick={() => void load(page.next_after_id!)}
                >
                    {t('加载更多区划')}
                </button>
            )}
            {error && (
                <p className="error" role="alert">
                    {t(error)}{' '}
                    <button type="button" onClick={() => void load()}>
                        {t('重试')}
                    </button>
                </p>
            )}
            <input type="hidden" name="parent_id" value={parentId ?? ''} />
        </div>
    );
}

function Editor({
    row,
    editable,
    structureEditable,
    parentEditable,
    parentTrail,
    api,
    busy,
    error,
    close,
    save,
}: {
    row: Row;
    editable: boolean;
    structureEditable: boolean;
    parentEditable: boolean;
    parentTrail: Row[];
    api: (path: string) => Promise<Page>;
    busy: boolean;
    error: string;
    close: () => void;
    save: (
        body: unknown,
        logo?: string | null,
        previewAfter?: boolean,
    ) => Promise<void>;
}) {
    const { t } = useI18n();
    const [reason, setReason] = useState('');
    const [cascade, setCascade] = useState(false);
    const [fields, setFields] = useState<Row>({ ...row });
    const [logoDraft, setLogoDraft] = useState(row.logo_custom || '');
    const [localError, setLocalError] = useState('');
    const detailsChanged =
        !row.id ||
        [
            'parent_id',
            'code',
            'name_cn',
            'name_en',
            'name_local',
            'name_pinyin',
            'name_jianpin',
            'level_type',
            'lat',
            'lng',
        ].some((key) => fields[key] !== row[key]);
    async function submit(event: React.FormEvent) {
        event.preventDefault();
        if (parentEditable && !fields.parent_id) {
            setLocalError('请选择父节点。');
            return;
        }
        setLocalError('');
        const keys = [
            'parent_id',
            'code',
            'name_cn',
            'name_en',
            'name_local',
            'name_pinyin',
            'name_jianpin',
            'level_type',
        ];
        const values: Row = {};
        for (const key of keys)
            if (
                fields[key] !== undefined &&
                (!row.id || fields[key] !== row[key])
            )
                values[key] = ['parent_id', 'level_type'].includes(key)
                    ? Number(fields[key])
                    : fields[key];
        const detail: Row = {};
        for (const key of ['lat', 'lng'])
            if (fields[key] !== row[key])
                detail[key] = fields[key] === '' ? null : Number(fields[key]);
        const changed =
            !row.id ||
            Object.keys(values).length > 0 ||
            Object.keys(detail).length > 0;
        await save(
            editable && changed
                ? {
                      action: row.id ? 'update' : 'create',
                      ...(row.id ? { id: row.id } : {}),
                      fields: values,
                      ...(Object.keys(detail).length ? { detail } : {}),
                      reason,
                  }
                : null,
            undefined,
            (event.nativeEvent as SubmitEvent).submitter?.getAttribute(
                'name',
            ) === 'publish',
        );
    }
    return (
        <Modal
            busy={busy}
            close={close}
            label="editor-heading"
            className="region-settings"
        >
            <div className="panel-title">
                <h2 id="editor-heading">
                    {row.id ? row.name_cn || row.name_en : t('新增区划')}
                    {row.id && (
                        <small>
                            {t('区划设置')} ·{' '}
                            {t(
                                levels[row.level_type] ||
                                    String(row.level_type),
                            )}
                        </small>
                    )}
                </h2>
                <button disabled={busy} onClick={close}>
                    {t('关闭')}
                </button>
            </div>
            <p className="review-explainer">
                {t('区划修改先保存为待发布内容，确认发布后生效。')}
            </p>
            <form onSubmit={submit}>
                {row.id && (
                    <section
                        className="settings-logo-row"
                        aria-label={t('设置 Logo')}
                    >
                        <RegionLogo
                            logo={logoDraft || defaultRegionLogo(row as any)}
                        />
                        <label>
                            {t('设置 Logo')}
                            <input
                                aria-label={t('Emoji 或 HTTPS 图片地址')}
                                placeholder={t('Emoji 或 HTTPS 图片地址')}
                                maxLength={2048}
                                value={logoDraft}
                                onChange={(event) =>
                                    setLogoDraft(event.target.value)
                                }
                            />
                            <small>
                                {t(
                                    '展示设置单独保存，立即生效。留空使用默认图标。',
                                )}
                            </small>
                        </label>
                        <button
                            type="button"
                            className="text"
                            disabled={busy || !logoDraft}
                            onClick={() => setLogoDraft('')}
                        >
                            {t('恢复默认')}
                        </button>
                        <button
                            type="button"
                            disabled={
                                busy || logoDraft === (row.logo_custom || '')
                            }
                            onClick={() => save(null, logoDraft || null)}
                        >
                            {t('保存展示设置')}
                        </button>
                    </section>
                )}
                {!editable && (
                    <dl className="settings-facts">
                        {[
                            ['name_cn', t('中文名称')],
                            ['name_en', t('英文名称')],
                            ['name_local', t('本地名称')],
                            ['code', t('行政代码')],
                        ].map(([key, label]) => (
                            <div key={key}>
                                <dt>{label}</dt>
                                <dd>{row[key] || '—'}</dd>
                            </div>
                        ))}
                    </dl>
                )}
                {editable && (
                    <fieldset className="settings-fields" disabled={busy}>
                        {[
                            {
                                title: t('名称信息'),
                                items: [
                                    ['name_cn', t('中文名称')],
                                    ['name_en', t('英文名称')],
                                    ['name_local', t('本地名称')],
                                    ['name_pinyin', t('拼音')],
                                    ['name_jianpin', t('简拼')],
                                ],
                            },
                            {
                                title: t('行政归属'),
                                items: [
                                    ['code', t('行政代码')],
                                    ['level_type', t('行政层级')],
                                ],
                            },
                            {
                                title: t('地理坐标'),
                                items: [
                                    ['lat', t('纬度')],
                                    ['lng', t('经度')],
                                ],
                            },
                        ].map(({ title, items }) => (
                            <section
                                className="editor-section"
                                key={items[0][0]}
                                aria-label={title}
                            >
                                <h3>{title}</h3>
                                <div className="form-grid">
                                    {items.map(([key, label]) => (
                                        <label key={key}>
                                            {label}
                                            {!structureEditable &&
                                            ['code', 'level_type'].includes(
                                                key,
                                            ) ? (
                                                <span className="settings-static-value">
                                                    {key === 'level_type'
                                                        ? t(
                                                              levels[
                                                                  fields[key]
                                                              ] ||
                                                                  String(
                                                                      fields[
                                                                          key
                                                                      ],
                                                                  ),
                                                          )
                                                        : fields[key]}
                                                </span>
                                            ) : key === 'level_type' ? (
                                                <select
                                                    value={fields[key]}
                                                    onChange={(e) =>
                                                        setFields({
                                                            ...fields,
                                                            [key]: Number(
                                                                e.target.value,
                                                            ),
                                                        })
                                                    }
                                                >
                                                    {Object.entries(levels).map(
                                                        ([id, text]) => (
                                                            <option
                                                                key={id}
                                                                value={id}
                                                            >
                                                                {t(text)}
                                                            </option>
                                                        ),
                                                    )}
                                                </select>
                                            ) : (
                                                <input
                                                    autoFocus={
                                                        key === 'name_cn'
                                                    }
                                                    required={
                                                        editable &&
                                                        [
                                                            'name_cn',
                                                            'code',
                                                        ].includes(key)
                                                    }
                                                    type={
                                                        ['lat', 'lng'].includes(
                                                            key,
                                                        )
                                                            ? 'number'
                                                            : 'text'
                                                    }
                                                    step="any"
                                                    min={
                                                        key === 'lat'
                                                            ? -90
                                                            : key === 'lng'
                                                              ? -180
                                                              : undefined
                                                    }
                                                    max={
                                                        key === 'lat'
                                                            ? 90
                                                            : key === 'lng'
                                                              ? 180
                                                              : undefined
                                                    }
                                                    value={fields[key] ?? ''}
                                                    onChange={(e) =>
                                                        setFields({
                                                            ...fields,
                                                            [key]: e.target
                                                                .value,
                                                        })
                                                    }
                                                />
                                            )}
                                        </label>
                                    ))}
                                </div>
                                {parentEditable &&
                                    items.some(([key]) => key === 'code') && (
                                        <ParentPicker
                                            rowId={row.id}
                                            initialTrail={parentTrail}
                                            api={api}
                                            busy={busy}
                                            onSelect={(id) => {
                                                setLocalError('');
                                                setFields((current) => ({
                                                    ...current,
                                                    parent_id: id,
                                                }));
                                            }}
                                        />
                                    )}
                            </section>
                        ))}
                    </fieldset>
                )}
                {editable && detailsChanged && (
                    <section
                        className="editor-section"
                        aria-label={t('修改说明')}
                    >
                        <h3>{t('修改说明')}</h3>
                        <label>
                            {t('修改原因')}
                            <textarea
                                required={detailsChanged}
                                maxLength={255}
                                placeholder={t('填写依据或官方公告来源')}
                                value={reason}
                                onChange={(e) => setReason(e.target.value)}
                            />
                        </label>
                    </section>
                )}
                {(localError || error) && (
                    <p role="alert" className="error">
                        {localError || error}
                    </p>
                )}
                <div className="modal-actions">
                    <button className="primary" disabled={busy}>
                        {busy ? t('处理中…') : t('保存待发布修改')}
                    </button>
                    <button type="submit" name="publish" disabled={busy}>
                        {t('保存并预览发布')}
                    </button>
                    {row.id &&
                        structureEditable &&
                        row.level_type >= 300 &&
                        parentTrail.some(
                            (node) =>
                                node.name_cn === '中国' &&
                                node.level_type < 300,
                        ) && (
                            <>
                                <label className="inline">
                                    <input
                                        type="checkbox"
                                        checked={cascade}
                                        onChange={(e) =>
                                            setCascade(e.target.checked)
                                        }
                                    />
                                    {t('包括全部后代')}
                                </label>
                                <button
                                    type="button"
                                    className="danger"
                                    disabled={busy || !reason.trim()}
                                    onClick={() => {
                                        if (row.has_children && !cascade) {
                                            setLocalError(
                                                '该节点有下级，请明确勾选包括全部后代后再删除。',
                                            );
                                            return;
                                        }
                                        if (
                                            confirm(
                                                t(
                                                    '删除 {0}{1}？数据将立即删除并记入日志。',
                                                    row.name_cn,
                                                    cascade
                                                        ? t(' 及全部后代')
                                                        : '',
                                                ),
                                            )
                                        )
                                            void save({
                                                action: 'delete',
                                                id: row.id,
                                                cascade,
                                                reason,
                                            });
                                    }}
                                >
                                    {t('删除区划')}
                                </button>
                            </>
                        )}
                </div>
            </form>
        </Modal>
    );
}
