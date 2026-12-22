/** Defaults are shared assets; overrides are keyed by stable region code. */
export function defaultRegionLogo(row: { level_type: number; code: string; name_local?: string; name_en?: string }) {
    const level = Number(row.level_type);
    if (level === 210 && /^[A-Z]{2}$/.test(row.name_local || ''))
        return [...row.name_local!].map((letter) => String.fromCodePoint(0x1f1e6 + letter.charCodeAt(0) - 65)).join('');
    if (level === 110) {
        const continents: Record<string, string> = {
            Asia: 'asia', Europe: 'europe', 'North America': 'north-america',
            'South America': 'south-america', Africa: 'africa', Oceania: 'oceania', Antarctica: 'antarctica',
        };
        return `/region-logos/${continents[row.name_en || ''] || 'world'}.svg`;
    }
    return `/region-logos/${[210,310,320,410,420,510,520,530,540,610,620,630,640,650,660,670,710,720,730,740,750,760,770,780,790,810,820].includes(level) ? `type-${level}` : 'world'}.svg`;
}

export function validateLogo(value: unknown): string | null {
    if (value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > 2048 || value !== value.trim())
        throw new Error('Logo 格式错误');
    if (/^https:\/\//i.test(value)) {
        const url = new URL(value);
        if (url.username || url.password) throw new Error('Logo 格式错误');
        return value;
    }
    // Plain text supports emoji. Markup, relative URLs and other schemes are rejected.
    if ([...value].length <= 16 && !/[\s<>/:.]/u.test(value)) return value;
    throw new Error('Logo 请使用 Emoji 或 HTTPS 图片地址');
}
