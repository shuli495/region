'use client';

import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useState,
} from 'react';
import Icon from './Icon';
import {
    localeStorageKey,
    resolveLocale,
    translate,
    type Locale,
} from './locale';

type I18n = {
    locale: Locale;
    setLocale: (locale: Locale) => void;
    t: (source: string, ...values: unknown[]) => string;
};
const Context = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: React.ReactNode }) {
    // Keep the initial client render identical to the server render.
    const [locale, updateLocale] = useState<Locale>('zh-CN');
    useEffect(() => {
        function restore() {
            let saved: string | null = null;
            try {
                saved = localStorage.getItem(localeStorageKey);
            } catch {}
            updateLocale(
                resolveLocale(
                    saved,
                    navigator.languages.length
                        ? navigator.languages
                        : [navigator.language],
                ),
            );
        }
        restore();
        const onStorage = (event: StorageEvent) => {
            if (event.key === localeStorageKey || event.key === null) restore();
        };
        window.addEventListener('storage', onStorage);
        window.addEventListener('languagechange', restore);
        return () => {
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('languagechange', restore);
        };
    }, []);
    useEffect(() => {
        document.documentElement.lang = locale;
        document.title = translate(
            locale,
            location.pathname.startsWith('/docs')
                ? 'API 文档 · Region'
                : 'Region · 行政区划控制台',
        );
    }, [locale]);
    const setLocale = useCallback((next: Locale) => {
        if (next !== 'zh-CN' && next !== 'en') return;
        updateLocale(next);
        try {
            localStorage.setItem(localeStorageKey, next);
        } catch {}
    }, []);
    const t = useCallback(
        (source: string, ...values: unknown[]) =>
            translate(locale, source, ...values),
        [locale],
    );
    const value = useMemo(
        () => ({ locale, setLocale, t }),
        [locale, setLocale, t],
    );
    return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useI18n() {
    const value = useContext(Context);
    if (!value) throw new Error('I18nProvider is required');
    return value;
}

export function LanguageSwitcher({ floating = false }: { floating?: boolean }) {
    const { locale, setLocale, t } = useI18n();
    return (
        <label
            className={`language-switcher${floating ? ' language-floating' : ''}`}
        >
            <Icon name="globe" />
            <select
                aria-label={t('语言')}
                value={locale}
                onChange={(event) => setLocale(event.target.value as Locale)}
            >
                <option value="zh-CN" lang="zh-CN">
                    简体中文
                </option>
                <option value="en" lang="en">
                    English
                </option>
            </select>
        </label>
    );
}
