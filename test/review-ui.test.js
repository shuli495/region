const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx'])
    require.extensions[ext] = (module, file) =>
        module._compile(
            ts.transpileModule(fs.readFileSync(file, 'utf8'), {
                compilerOptions: {
                    module: ts.ModuleKind.CommonJS,
                    target: ts.ScriptTarget.ES2022,
                    jsx: ts.JsxEmit.ReactJSX,
                    esModuleInterop: true,
                },
            }).outputText,
            file,
        );
const { I18nProvider } = require('../app/ui/I18n.tsx');
const { FieldDiff } = require('../app/ui/ReviewWorkspace.tsx');
const { default: SyncStatus, syncState } = require('../app/ui/SyncStatus.tsx');
const render = (node) =>
    renderToStaticMarkup(React.createElement(I18nProvider, null, node));
test('domestic and overseas technical states share five actionable status labels', () => {
    assert.equal(syncState('conflicts'), syncState('ready'));
    assert.equal(syncState('fetching'), syncState('applying'));
    assert.equal(syncState('pending'), syncState('waiting_quota'));
    assert.match(
        render(React.createElement(SyncStatus, { status: 'ready' })),
        /待确认/,
    );
    assert.match(
        render(React.createElement(SyncStatus, { status: 'waiting_quota' })),
        /等待中/,
    );
});
test('field comparison labels both sides and suppresses unchanged or missing source fields', () => {
    const html = render(
        React.createElement(FieldDiff, {
            before: { name_cn: '旧名称', name_en: 'same', parent_id: 12 },
            after: { name_cn: '新名称', name_en: 'same' },
            partial: true,
            afterLabel: '来源数据',
        }),
    );
    assert.match(html, /旧名称/);
    assert.match(html, /新名称/);
    assert.match(html, /当前数据/);
    assert.match(html, /来源数据/);
    assert.doesNotMatch(html, /same/);
    assert.doesNotMatch(html, /父级/);
    const removed = render(
        React.createElement(FieldDiff, {
            before: { name_cn: '删除名称' },
            after: null,
        }),
    );
    assert.match(removed, /删除名称/);
    assert.match(removed, /未提供/);
});

// Render loaded conflict states without network or a live database.
function renderConflicts(records, source = 'overseas') {
    const original = React.useState;
    const state = [
        'zh-CN',
        {
            records,
            pending: records.length,
            resolved: 0,
            total: records.length,
            pages: 1,
            kinds: {},
            parents: {},
        },
        '',
        '',
        'pending',
        1,
        0,
        [],
        '',
        false,
        false,
        '',
        '',
        null,
        '',
        [],
        '',
    ];
    React.useState = () => [state.shift(), () => {}];
    try {
        const { ConflictWorkspace } = require('../app/ui/ReviewWorkspace.tsx');
        return render(
            React.createElement(ConflictWorkspace, {
                source,
                scope: source === 'mca' ? '202610' : 'DE',
                title: 'Review',
                api: async () => ({}),
                refresh: async () => {},
                close() {},
                onPreview() {},
            }),
        );
    } finally {
        React.useState = original;
    }
}
test('conflicts show source, before/after and decisions without technical payloads', () => {
    const html = renderConflicts([
        {
            key: 'osm:relation/123',
            kind: 'local_changed',
            action: 'keep_local',
            detail: {
                description: '名称需要核对',
                local: { name_cn: '旧名称' },
                remote: {
                    source: 'osm',
                    external_id: 'relation/123',
                    name_cn: '新名称',
                    source_version: 'hidden-version',
                },
                baseline: { name_cn: 'hidden-baseline' },
            },
        },
    ]);
    for (const text of [
        '来源接口',
        'OpenStreetMap',
        'relation/123',
        '前后数据',
        '旧名称',
        '新名称',
        '处理方式',
        '保留当前数据',
        '采用来源数据',
        '撤销决定',
    ])
        assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /技术详情|hidden-version|hidden-baseline/);
});
test('missing records keep every candidate separate and never imply the first is authoritative', () => {
    const html = renderConflicts(
        [
            {
                key: '123',
                kind: 'remote_missing',
                detail: {
                    description: '来源未找到',
                    local: { name_cn: '旧地区', code: '123' },
                    remote_candidates: [
                        { name: '候选甲', code: '124' },
                        { name: '候选乙', code: '125' },
                    ],
                },
            },
        ],
        'mca',
    );
    for (const text of [
        '民政部行政区划接口',
        'dmfw.mca.gov.cn/9095/xzqh/getList',
        '来源未找到',
        '旧地区',
        '候选甲',
        '候选乙',
        '采用新代码',
    ])
        assert.ok(html.includes(text), text);
    const deleted = renderConflicts([
        {
            key: 'osm:relation/123',
            kind: 'missing',
            detail: {
                description: '来源已删除',
                local: { name_cn: '旧地区' },
                remote: { source: 'osm', deleted: true },
            },
        },
    ]);
    assert.match(deleted, /来源未找到/);
    assert.doesNotMatch(deleted, /字段值没有变化/);
});
