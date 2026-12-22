import english from './locales/en.json';

export type Locale = 'zh-CN' | 'en';
export const localeStorageKey = 'region.locale';

export function resolveLocale(
    saved: string | null,
    languages: readonly string[],
): Locale {
    if (saved === 'zh-CN' || saved === 'en') return saved;
    for (const language of languages) {
        if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
        if (/^en(?:-|$)/i.test(language)) return 'en';
    }
    return 'en';
}

export function translate(
    locale: Locale,
    source: string | null | undefined,
    ...values: unknown[]
): string {
    source = source ?? '';
    const key = source.trim();
    const dictionary: Record<string, string> = english;
    const text =
        locale === 'en' && Object.hasOwn(dictionary, key)
            ? source.slice(0, source.indexOf(key)) +
              dictionary[key] +
              source.slice(source.indexOf(key) + key.length)
            : source;
    return text.replace(/\{(\d+)\}/g, (placeholder, index: string) => {
        const value = values[Number(index)];
        if (value === undefined) return placeholder;
        return typeof value === 'number'
            ? value.toLocaleString(locale)
            : String(value ?? '');
    });
}

export function countryName(
    locale: Locale,
    country?: {
        code?: string;
        name_cn?: string | null;
        name_en?: string | null;
    } | null,
): string {
    if (!country) return '';
    const names =
        locale === 'en'
            ? [country.name_en, country.name_cn]
            : [country.name_cn, country.name_en];
    const name = names.find((value) => value?.trim());
    if (name) return name.trim();
    const code = country.code?.trim().toUpperCase();
    if (!code || !/^[A-Z]{2}$/.test(code)) return '';
    return (
        new Intl.DisplayNames([locale], {
            type: 'region',
            fallback: 'none',
        }).of(code) || code
    );
}
