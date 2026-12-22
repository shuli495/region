'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Modal from './Modal';
import Icon from './Icon';
import { useI18n } from './I18n';

type Key = {
    id: number;
    name: string;
    key_prefix: string;
    status: string;
    expires_at: string | null;
    expired: number;
    created_at: string;
};
type Counts = {
    requests: number;
    errors: number;
    success: number;
    avg_ms: number;
};
type Usage = {
    summary: Counts;
    daily: (Counts & { date: string })[];
    keys: (Counts & {
        key_id: number;
        name: string;
        key_prefix: string;
        last_used_at: string;
    })[];
    endpoints: (Counts & { endpoint: string })[];
};
type Api = (path: string, body?: unknown) => Promise<any>;
const statusNames: Record<string, string> = {
    enabled: '启用',
    disabled: '已停用',
    revoked: '已撤销',
};
function inputDate(value: string | null) {
    if (!value) return '';
    const timestamp = new Date(value);
    return new Date(timestamp.getTime() - timestamp.getTimezoneOffset() * 60000)
        .toISOString()
        .slice(0, 16);
}
export default function ApiAccessPanel({
    mode,
    api,
    revision,
}: {
    mode: 'keys' | 'usage';
    api: Api;
    revision: number;
}) {
    const { t, locale } = useI18n();
    const format = (value: number) => value.toLocaleString(locale);
    const date = (value: string | null) =>
        value
            ? new Date(value).toLocaleString(locale, { hour12: false })
            : t('永不过期');
    const [keys, setKeys] = useState<Key[]>([]);
    const [usage, setUsage] = useState<Usage | null>(null);
    const [days, setDays] = useState('30');
    const [keyFilter, setKeyFilter] = useState('');
    const [filter, setFilter] = useState('');
    const [editing, setEditing] = useState<Key | 'new' | null>(null);
    const [secret, setSecret] = useState<{ id: number; key: string } | null>(
        null,
    );
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(true);
    const [notice, setNotice] = useState('');
    const sequence = useRef(0);
    const refresh = useCallback(async () => {
        const requestId = ++sequence.current;
        setLoading(true);
        try {
            const [keyRows, stats] = await Promise.all([
                api('/version/api-keys'),
                mode === 'usage'
                    ? api(
                          `/version/usage?days=${days}${keyFilter ? `&key_id=${keyFilter}` : ''}`,
                      )
                    : Promise.resolve(null),
            ]);
            if (requestId !== sequence.current) return;
            setKeys(keyRows);
            setUsage(stats);
        } finally {
            if (requestId === sequence.current) setLoading(false);
        }
    }, [api, mode, days, keyFilter]);
    useEffect(() => {
        setError('');
        setUsage(null);
        void refresh().catch((e) => setError(e.message));
        return () => {
            sequence.current++;
        };
    }, [refresh, revision]);
    async function act(work: () => Promise<void>, message: string) {
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await work();
            await refresh();
            setNotice(message);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }
    async function copy() {
        try {
            await navigator.clipboard.writeText(secret!.key);
            setNotice('Key 已复制');
        } catch {
            setNotice('无法自动复制，请手动选择并复制下方 Key');
        }
    }
    const visibleKeys = keys.filter((key) =>
        `${key.name} ${key.key_prefix}`
            .toLowerCase()
            .includes(filter.toLowerCase()),
    );
    return (
        <div className="access-panel">
            {error && (
                <p role="alert" className="error">
                    {t(error)}
                </p>
            )}
            {notice && (
                <p role="status" className="notice banner">
                    {t(notice)}
                </p>
            )}
            {secret && (
                <section
                    className="secret-panel"
                    aria-label={t('新生成的授权 Key')}
                >
                    <div>
                        <h2>{t('请保存这个 Key')}</h2>
                        <p>
                            {t(
                                '完整内容只在本次创建或轮换后显示。关闭后无法再次查看，请妥善保存。',
                            )}
                        </p>
                    </div>
                    <label>
                        {t('完整授权 Key')}
                        <input
                            readOnly
                            value={secret.key}
                            onFocus={(event) => event.target.select()}
                        />
                    </label>
                    <div className="tools">
                        <button className="primary" onClick={copy}>
                            {t('复制 Key')}
                        </button>
                        <button onClick={() => setSecret(null)}>
                            {t('已保存，关闭显示')}
                        </button>
                    </div>
                </section>
            )}
            {mode === 'keys' ? (
                <>
                    <section className="access-intro">
                        <div>
                            <p>
                                {t(
                                    '停用可以恢复；撤销不可恢复。轮换后旧 Key 失效，用量历史继续保留。',
                                )}
                            </p>
                        </div>
                        <a
                            className="text"
                            href="/docs"
                            target="_blank"
                            rel="noreferrer"
                        >
                            {t('查看接入文档 ')}
                            <Icon name="external" />
                        </a>
                    </section>
                    <section className="panel">
                        <div className="panel-toolbar">
                            <div>
                                <h2>{t('授权 Key')}</h2>
                                <span className="muted">
                                    {t(
                                        '{0} 个有效 · {1} 个总计',
                                        keys.filter(
                                            (key) =>
                                                key.status === 'enabled' &&
                                                !key.expired,
                                        ).length,
                                        keys.length,
                                    )}
                                </span>
                            </div>
                            <div className="tools">
                                <input
                                    aria-label={t('筛选授权 Key')}
                                    placeholder={t('按名称或 Key 前缀筛选')}
                                    value={filter}
                                    onChange={(e) => setFilter(e.target.value)}
                                />
                                <button
                                    className="primary"
                                    disabled={busy || loading || !!secret}
                                    onClick={() => {
                                        setError('');
                                        setEditing('new');
                                    }}
                                >
                                    <Icon name="plus" />
                                    {t(' 创建 Key')}
                                </button>
                            </div>
                        </div>
                        <div className="table-scroll">
                            <table>
                                <thead>
                                    <tr>
                                        <th>{t('名称 / Key 前缀')}</th>
                                        <th>{t('状态')}</th>
                                        <th>{t('有效期')}</th>
                                        <th>{t('创建时间')}</th>
                                        <th>{t('操作')}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {visibleKeys.map((key) => (
                                        <tr key={key.id}>
                                            <td>
                                                <strong>{key.name}</strong>
                                                <small className="mono muted">
                                                    {key.key_prefix}…
                                                </small>
                                            </td>
                                            <td>
                                                <span
                                                    className={`badge ${key.status === 'enabled' && !key.expired ? 'applied' : key.status === 'revoked' ? 'failed' : 'draft'}`}
                                                >
                                                    {key.status === 'enabled' &&
                                                    key.expired
                                                        ? t('已过期')
                                                        : t(
                                                              statusNames[
                                                                  key.status
                                                              ] || key.status,
                                                          )}
                                                </span>
                                            </td>
                                            <td>{date(key.expires_at)}</td>
                                            <td className="muted">
                                                {date(key.created_at)}
                                            </td>
                                            <td>
                                                <div className="key-actions">
                                                    {key.status !==
                                                    'revoked' ? (
                                                        <>
                                                            <button
                                                                className="text"
                                                                disabled={busy}
                                                                onClick={() => {
                                                                    setError(
                                                                        '',
                                                                    );
                                                                    setEditing(
                                                                        key,
                                                                    );
                                                                }}
                                                            >
                                                                {t('编辑')}
                                                            </button>
                                                            <button
                                                                className="text"
                                                                disabled={busy}
                                                                onClick={() =>
                                                                    act(
                                                                        async () => {
                                                                            await api(
                                                                                '/version/api-keys/update',
                                                                                {
                                                                                    id: key.id,
                                                                                    name: key.name,
                                                                                    expires_at:
                                                                                        key.expires_at,
                                                                                    status:
                                                                                        key.status ===
                                                                                        'enabled'
                                                                                            ? 'disabled'
                                                                                            : 'enabled',
                                                                                },
                                                                            );
                                                                        },
                                                                        key.status ===
                                                                            'enabled'
                                                                            ? t(
                                                                                  'Key 已停用',
                                                                              )
                                                                            : t(
                                                                                  'Key 已启用；有效期保持不变',
                                                                              ),
                                                                    )
                                                                }
                                                            >
                                                                {key.status ===
                                                                'enabled'
                                                                    ? t('停用')
                                                                    : t('启用')}
                                                            </button>
                                                            <button
                                                                className="text"
                                                                disabled={
                                                                    busy ||
                                                                    !!secret
                                                                }
                                                                onClick={() => {
                                                                    if (
                                                                        confirm(
                                                                            t(
                                                                                '轮换「{0}」？旧 Key 将立即失效，需要更新调用方配置。',
                                                                                key.name,
                                                                            ),
                                                                        )
                                                                    )
                                                                        void act(
                                                                            async () => {
                                                                                setSecret(
                                                                                    await api(
                                                                                        '/version/api-keys/rotate',
                                                                                        {
                                                                                            id: key.id,
                                                                                        },
                                                                                    ),
                                                                                );
                                                                            },
                                                                            '已轮换，请保存新的 Key',
                                                                        );
                                                                }}
                                                            >
                                                                {t('轮换')}
                                                            </button>
                                                            <button
                                                                className="text danger"
                                                                disabled={busy}
                                                                onClick={() => {
                                                                    if (
                                                                        confirm(
                                                                            t(
                                                                                '撤销「{0}」？此操作不可恢复，历史用量仍会保留。',
                                                                                key.name,
                                                                            ),
                                                                        )
                                                                    )
                                                                        void act(
                                                                            async () => {
                                                                                await api(
                                                                                    '/version/api-keys/revoke',
                                                                                    {
                                                                                        id: key.id,
                                                                                    },
                                                                                );
                                                                                if (
                                                                                    secret?.id ===
                                                                                    key.id
                                                                                )
                                                                                    setSecret(
                                                                                        null,
                                                                                    );
                                                                            },
                                                                            'Key 已撤销',
                                                                        );
                                                                }}
                                                            >
                                                                {t('撤销')}
                                                            </button>
                                                        </>
                                                    ) : (
                                                        <span className="muted">
                                                            {t(
                                                                '历史用量已保留',
                                                            )}
                                                        </span>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                        {!visibleKeys.length && (
                            <div className="empty">
                                {loading
                                    ? t('正在加载授权 Key…')
                                    : keys.length
                                      ? t('没有匹配的 Key')
                                      : t(
                                            '还没有授权 Key，创建后即可调用区划 API。',
                                        )}
                            </div>
                        )}
                        <footer className="panel-footer">
                            {t(
                                '调用方式：X-API-Key 请求头 · 管理令牌不能用于公共查询',
                            )}
                        </footer>
                    </section>
                </>
            ) : (
                <>
                    <section className="panel usage-controls">
                        <div>
                            <p>
                                {t(
                                    '北京时间逐日汇总 · 不包含后台操作和文档浏览',
                                )}
                            </p>
                        </div>
                        <div className="tools">
                            <label>
                                {t('时间范围')}
                                <select
                                    value={days}
                                    onChange={(e) => setDays(e.target.value)}
                                >
                                    <option value="7">{t('最近 7 天')}</option>
                                    <option value="30">
                                        {t('最近 30 天')}
                                    </option>
                                    <option value="90">
                                        {t('最近 90 天')}
                                    </option>
                                </select>
                            </label>
                            <label>
                                {t('授权 Key')}
                                <select
                                    value={keyFilter}
                                    onChange={(e) =>
                                        setKeyFilter(e.target.value)
                                    }
                                >
                                    <option value="">{t('全部 Key')}</option>
                                    <option value="0">
                                        {t('未识别 / 未提供 Key')}
                                    </option>
                                    {keys.map((key) => (
                                        <option key={key.id} value={key.id}>
                                            {key.name} · {key.key_prefix}…
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <button
                                disabled={loading || busy}
                                onClick={() => {
                                    setError('');
                                    void refresh().catch((e) =>
                                        setError(e.message),
                                    );
                                }}
                            >
                                {t('刷新统计')}
                            </button>
                        </div>
                    </section>
                    {loading && !usage ? (
                        <div className="empty">{t('正在汇总用量…')}</div>
                    ) : (
                        usage && (
                            <>
                                <div className="stats usage-stats">
                                    <div>
                                        <span>{t('总调用量')}</span>
                                        <strong>
                                            {format(usage.summary.requests)}
                                        </strong>
                                        <small>{t('最近 {0} 天', days)}</small>
                                    </div>
                                    <div>
                                        <span>{t('成功率')}</span>
                                        <strong>
                                            {usage.summary.requests
                                                ? `${((usage.summary.success / usage.summary.requests) * 100).toFixed(1)}%`
                                                : '—'}
                                        </strong>
                                        <small>
                                            {t(
                                                '{0} 次成功',
                                                format(usage.summary.success),
                                            )}
                                        </small>
                                    </div>
                                    <div>
                                        <span>{t('错误请求')}</span>
                                        <strong>
                                            {format(usage.summary.errors)}
                                        </strong>
                                        <small>{t('包含鉴权和参数错误')}</small>
                                    </div>
                                    <div>
                                        <span>{t('平均处理耗时')}</span>
                                        <strong>
                                            {usage.summary.requests
                                                ? `${usage.summary.avg_ms} ms`
                                                : '—'}
                                        </strong>
                                        <small>{t('不含网络和统计写入')}</small>
                                    </div>
                                </div>
                                <section className="panel usage-trend">
                                    <div className="panel-title">
                                        <h2>{t('每日调用量')}</h2>
                                        <span className="muted">
                                            {t('绿色：成功 · 橙色：错误')}
                                        </span>
                                    </div>
                                    {usage.summary.requests ? (
                                        <div
                                            className="usage-chart"
                                            role="img"
                                            aria-label={t(
                                                '最近{0}天的每日调用量，共{1}次',
                                                days,
                                                usage.summary.requests,
                                            )}
                                        >
                                            <div className="usage-bars">
                                                {usage.daily.map((day) => {
                                                    const max = Math.max(
                                                        ...usage.daily.map(
                                                            (row) =>
                                                                row.requests,
                                                        ),
                                                        1,
                                                    );
                                                    return (
                                                        <div
                                                            className="usage-bar"
                                                            key={day.date}
                                                            title={t(
                                                                '{0}：{1}次，错误{2}次',
                                                                day.date,
                                                                day.requests,
                                                                day.errors,
                                                            )}
                                                        >
                                                            <span
                                                                style={{
                                                                    height: `${(day.errors / max) * 100}%`,
                                                                }}
                                                                className="bar-error"
                                                            />
                                                            <span
                                                                style={{
                                                                    height: `${(day.success / max) * 100}%`,
                                                                }}
                                                                className="bar-success"
                                                            />
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                            <div className="chart-axis">
                                                <span>
                                                    {usage.daily[0]?.date}
                                                </span>
                                                <span>
                                                    {usage.daily.at(-1)?.date}
                                                </span>
                                            </div>
                                        </div>
                                    ) : (
                                        <div className="empty">
                                            {t(
                                                '当前范围暂无调用记录。使用授权 Key 调用接口后，在这里查看统计。',
                                            )}
                                        </div>
                                    )}
                                    <details className="usage-details">
                                        <summary>{t('查看每日明细')}</summary>
                                        <div className="table-scroll">
                                            <table>
                                                <thead>
                                                    <tr>
                                                        <th>{t('日期')}</th>
                                                        <th>{t('调用量')}</th>
                                                        <th>{t('错误')}</th>
                                                        <th>{t('平均耗时')}</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {usage.daily.map((day) => (
                                                        <tr key={day.date}>
                                                            <td>{day.date}</td>
                                                            <td>
                                                                {format(
                                                                    day.requests,
                                                                )}
                                                            </td>
                                                            <td>
                                                                {format(
                                                                    day.errors,
                                                                )}
                                                            </td>
                                                            <td>
                                                                {day.avg_ms} ms
                                                            </td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    </details>
                                </section>
                                <section className="panel">
                                    <div className="panel-title">
                                        <h2>{t('按 Key 汇总')}</h2>
                                    </div>
                                    <div className="table-scroll">
                                        <table>
                                            <thead>
                                                <tr>
                                                    <th>{t('授权 Key')}</th>
                                                    <th>{t('调用量')}</th>
                                                    <th>{t('成功 / 错误')}</th>
                                                    <th>{t('平均耗时')}</th>
                                                    <th>{t('最近调用')}</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {usage.keys.map((key) => (
                                                    <tr key={key.key_id}>
                                                        <td>
                                                            {key.name}
                                                            <small className="muted mono">
                                                                {key.key_prefix
                                                                    ? `${key.key_prefix}…`
                                                                    : t(
                                                                          '鉴权失败',
                                                                      )}
                                                            </small>
                                                        </td>
                                                        <td>
                                                            {format(
                                                                key.requests,
                                                            )}
                                                        </td>
                                                        <td>
                                                            {format(
                                                                key.success,
                                                            )}{' '}
                                                            /{' '}
                                                            {format(key.errors)}
                                                        </td>
                                                        <td>{key.avg_ms} ms</td>
                                                        <td>
                                                            {date(
                                                                key.last_used_at,
                                                            )}
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                    {!usage.keys.length && (
                                        <div className="empty">
                                            {t('暂无 Key 用量')}
                                        </div>
                                    )}
                                </section>
                                <section className="panel">
                                    <div className="panel-title">
                                        <h2>{t('按接口汇总')}</h2>
                                    </div>
                                    <div className="table-scroll">
                                        <table>
                                            <thead>
                                                <tr>
                                                    <th>{t('接口')}</th>
                                                    <th>{t('调用量')}</th>
                                                    <th>{t('错误')}</th>
                                                    <th>{t('平均耗时')}</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {usage.endpoints.map(
                                                    (endpoint) => (
                                                        <tr
                                                            key={
                                                                endpoint.endpoint
                                                            }
                                                        >
                                                            <td className="mono">
                                                                {
                                                                    endpoint.endpoint
                                                                }
                                                            </td>
                                                            <td>
                                                                {format(
                                                                    endpoint.requests,
                                                                )}
                                                            </td>
                                                            <td>
                                                                {format(
                                                                    endpoint.errors,
                                                                )}
                                                            </td>
                                                            <td>
                                                                {
                                                                    endpoint.avg_ms
                                                                }{' '}
                                                                ms
                                                            </td>
                                                        </tr>
                                                    ),
                                                )}
                                            </tbody>
                                        </table>
                                    </div>
                                    {!usage.endpoints.length && (
                                        <div className="empty">
                                            {t('暂无接口用量')}
                                        </div>
                                    )}
                                </section>
                                <p className="footnote">
                                    {t(
                                        '从功能启用后开始累计；统计写入失败或数据库不可用时，部分请求可能无法记账。',
                                    )}
                                </p>
                            </>
                        )
                    )}
                </>
            )}
            {editing && (
                <KeyEditor
                    key={typeof editing === 'string' ? 'new' : editing.id}
                    item={editing === 'new' ? null : editing}
                    busy={busy}
                    error={t(error)}
                    close={() => setEditing(null)}
                    save={async (values) =>
                        act(
                            async () => {
                                if (editing === 'new')
                                    setSecret(
                                        await api('/version/api-keys', values),
                                    );
                                else
                                    await api('/version/api-keys/update', {
                                        ...values,
                                        id: editing.id,
                                    });
                                setEditing(null);
                            },
                            editing === 'new'
                                ? t('Key 已创建，请保存完整内容')
                                : t('Key 设置已保存'),
                        )
                    }
                />
            )}
        </div>
    );
}
function KeyEditor({
    item,
    busy,
    error,
    close,
    save,
}: {
    item: Key | null;
    busy: boolean;
    error: string;
    close: () => void;
    save: (values: {
        name: string;
        status: string;
        expires_at: string | null;
    }) => Promise<void>;
}) {
    const { t } = useI18n();
    const [name, setName] = useState(item?.name || '');
    const [expires, setExpires] = useState(inputDate(item?.expires_at || null));
    const [status, setStatus] = useState(item?.status || 'enabled');
    return (
        <Modal busy={busy} close={close} className="key-editor" label="key-editor-title">
            <div className="panel-title">
                <h2 id="key-editor-title">
                    {item ? t('编辑授权 Key') : t('创建授权 Key')}
                </h2>
                <button disabled={busy} onClick={close}>
                    {t('关闭')}
                </button>
            </div>
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    void save({
                        name,
                        status,
                        expires_at: expires
                            ? new Date(expires).toISOString()
                            : null,
                    });
                }}
            >
                <label>
                    {t('名称')}
                    <input
                        autoFocus
                        required
                        maxLength={100}
                        placeholder={t('例如：官网地区选择器')}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                    />
                </label>
                <label>
                    {t('到期时间（本地时区，留空表示永不过期）')}
                    <input
                        type="datetime-local"
                        value={expires}
                        onChange={(e) => setExpires(e.target.value)}
                    />
                </label>
                {item && (
                    <label>
                        {t('状态')}
                        <select
                            value={status}
                            onChange={(e) => setStatus(e.target.value)}
                        >
                            <option value="enabled">{t('启用')}</option>
                            <option value="disabled">{t('停用')}</option>
                        </select>
                    </label>
                )}
                {error && (
                    <p role="alert" className="error">
                        {t(error)}
                    </p>
                )}
                <div className="modal-actions">
                    <button className="primary" disabled={busy}>
                        {busy
                            ? t('保存中…')
                            : item
                              ? t('保存设置')
                              : t('创建并显示 Key')}
                    </button>
                </div>
            </form>
        </Modal>
    );
}
