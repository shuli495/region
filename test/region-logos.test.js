const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { defaultRegionLogo, validateLogo } = require('../dist/app/service/RegionLogos');
const Mysql = require('../dist/config/db/Mysql').default;
const regions = require('../dist/app/service/RegionService').default;

test('country flags, unique continent drawings and all default assets', () => {
    assert.equal(defaultRegionLogo({ level_type: 210, name_local: 'CN' }), '🇨🇳');
    assert.equal(defaultRegionLogo({ level_type: 210, name_local: 'US' }), '🇺🇸');
    const continents = ['Asia', 'Europe', 'North America', 'South America', 'Africa', 'Oceania', 'Antarctica'];
    const drawings = continents.map(name_en => defaultRegionLogo({ level_type: 110, name_en }));
    assert.equal(new Set(drawings).size, 7);
    for (const logo of [...drawings, ...[210,310,320,410,420,510,520,530,540,610,620,630,640,650,660,670,710,720,730,740,750,760,770,780,790,810,820,999].map(level_type => defaultRegionLogo({ level_type }))])
        assert.ok(fs.existsSync(`public${logo}`), logo);
    assert.equal(defaultRegionLogo({ level_type: 760, code: '1' }), defaultRegionLogo({ level_type: 760, code: '2' }));
});

test('logo settings validate and reset overrides without editing region records', async () => {
    assert.equal(validateLogo('🇨🇳'), '🇨🇳');
    assert.equal(validateLogo('https://example.com/icon.png'), 'https://example.com/icon.png');
    for (const bad of [undefined, {}, 'javascript:alert(1)', 'data:image/svg+xml,x', '//host/icon', 'http://host/icon', 'https://user:pass@host/icon', '<svg>'])
        assert.throws(() => validateLogo(bad));
    const calls = [];
    Mysql.client = { execute: async (sql, values) => { calls.push({ sql, values }); return [[{ code: '1' }]]; } };
    await regions.setLogo({ id: 1, logo: '🌏' });
    assert.match(calls[1].sql, /^INSERT INTO region_logo/);
    assert.deepEqual(calls[1].values, ['1', '🌏']);
    await regions.setLogo({ id: 1, logo: null });
    assert.match(calls[3].sql, /^DELETE FROM region_logo/);
    await assert.rejects(regions.setLogo({ id: 0, logo: '🌏' }));
    Mysql.client = { execute: async () => [[]] };
    await assert.rejects(regions.setLogo({ id: 1, logo: '🌏' }), /节点不存在/);
});

test('region API returns overrides and country defaults', async () => {
    Mysql.client = { execute: async () => [[
        { id: 1, level_type: 210, name_local: 'CN', logo_custom: null },
        { id: 2, level_type: 760, logo_custom: '🌷' },
    ]] };
    const result = await regions.query();
    assert.equal(result.records[0].logo, '🇨🇳');
    assert.equal(result.records[1].logo, '🌷');
});
