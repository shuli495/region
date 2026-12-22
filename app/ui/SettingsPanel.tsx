'use client';
import { useEffect, useState } from 'react';
import { useI18n } from './I18n';

type Props = {
    api: (path: string, body?: unknown) => Promise<any>;
};

export default function SettingsPanel({ api }: Props) {
    const { t } = useI18n();
    const [settings, setSettings] = useState<{
        enabled: boolean;
        url: string;
    } | null>(null);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => {
        let active = true;
        api('/version/editions/settings').then(
            (data) => {
                if (active) setSettings(data);
            },
            (e) => {
                if (active) setError(e.message);
            },
        );
        return () => {
            active = false;
        };
    }, [api]);
    async function save() {
        setSaving(true);
        setError('');
        try {
            setSettings(await api('/version/editions/settings', settings));
            setSaved(true);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setSaving(false);
        }
    }
    return (
        <section className="panel">
            <div className="panel-title">
                <h2>{t('数据包自动更新')}</h2>
            </div>
            {!settings && !error && (
                <div className="job" role="status">
                    {t('加载中…')}
                </div>
            )}
            {settings && (
                <form
                    className="job update-settings"
                    onChange={() => setSaved(false)}
                    onSubmit={(e) => {
                        e.preventDefault();
                        void save();
                    }}
                >
                    <label className="edition-switch">
                        <input
                            type="checkbox"
                            checked={settings.enabled}
                            disabled={saving}
                            onChange={(e) =>
                                setSettings({
                                    ...settings,
                                    enabled: e.target.checked,
                                })
                            }
                        />
                        {t('启动时及每小时检查更新')}
                    </label>
                    <label>
                        {t('更新包地址')}
                        <input
                            type="url"
                            placeholder={t('留空使用默认 GitHub 仓库')}
                            value={settings.url}
                            disabled={saving}
                            onChange={(e) =>
                                setSettings({
                                    ...settings,
                                    url: e.target.value,
                                })
                            }
                        />
                    </label>
                    <div className="tools">
                        <button
                            className="primary"
                            type="submit"
                            disabled={saving}
                        >
                            {saving ? t('保存中…') : t('保存设置')}
                        </button>
                        {saved && (
                            <span role="status" className="notice">
                                {t('设置已保存')}
                            </span>
                        )}
                    </div>
                </form>
            )}
            {error && (
                <div role="alert" className="error banner">
                    {t(error)}
                </div>
            )}
        </section>
    );
}
