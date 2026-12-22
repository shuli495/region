const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');
const filename = path.resolve(__dirname, '../app/ui/locale.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
    },
}).outputText;
const exportsObject = {};
vm.runInNewContext(compiled, {
    exports: exportsObject,
    require: createRequire(filename),
});
const { resolveLocale, translate, countryName } = exportsObject;
const english = require('../app/ui/locales/en.json');

test('country labels prefer the selected language and fall back to another available name', () => {
    const country = { code: 'LU', name_cn: '卢森堡', name_en: 'Luxembourg' };
    assert.equal(countryName('zh-CN', country), '卢森堡');
    assert.equal(countryName('en', country), 'Luxembourg');
    assert.equal(
        countryName('zh-CN', { ...country, name_cn: '  ' }),
        'Luxembourg',
    );
    assert.equal(countryName('en', { ...country, name_en: null }), '卢森堡');
    assert.equal(countryName('zh-CN', { code: 'LU' }), '卢森堡');
    assert.equal(countryName('en', { code: 'LU' }), 'Luxembourg');
    assert.equal(countryName('en', null), '');
});

test('saved language wins; otherwise use the first supported system language', () => {
    assert.equal(resolveLocale('en', ['zh-CN']), 'en');
    assert.equal(resolveLocale('zh-CN', ['en-US']), 'zh-CN');
    assert.equal(resolveLocale(null, ['en-GB', 'zh-CN']), 'en');
    assert.equal(resolveLocale(null, ['zh-TW', 'en-US']), 'zh-CN');
    assert.equal(resolveLocale('invalid', ['fr-FR', 'zh-CN']), 'zh-CN');
    assert.equal(resolveLocale(null, ['ja-JP']), 'en');
    assert.equal(resolveLocale(null, []), 'en');
});

test('translations preserve values, whitespace and unknown source data', () => {
    assert.equal(
        translate('en', '有 {0} 个数据包待更新', 1234),
        '1,234 packages awaiting update',
    );
    assert.equal(
        translate('zh-CN', '有 {0} 个数据包待更新', 3),
        '有 3 个数据包待更新',
    );
    assert.equal(translate('en', ' 加载更多 '), ' Load more ');
    assert.equal(translate('en', '原始上游错误'), '原始上游错误');
    assert.equal(
        translate('en', '关联已有节点 #{0}', '$&{1}'),
        'Link existing region #$&{1}',
    );
    assert.equal(translate('en', '__proto__'), '__proto__');
});

test('all interface translation keys exist and English preserves interpolation placeholders', () => {
    const files = [
        'Dashboard',
        'EditionPanel',
        'SettingsPanel',
        'ApiAccessPanel',
        'ScheduleFields',
        'OverseasSyncPanel',
        'OverseasAdvice',
        'I18n',
        'ReviewWorkspace',
        'ReviewQueue',
        'PublishBatch',
        'SyncStatus',
        'VersionSelect',
    ].map((name) => path.resolve(__dirname, `../app/ui/${name}.tsx`));
    files.push(path.resolve(__dirname, '../app/docs/Docs.tsx'));
    const placeholders = (text) =>
        [...text.matchAll(/\{\d+\}/g)].map((match) => match[0]).sort();
    for (const [key, value] of Object.entries(english)) {
        assert.ok(value.trim(), key);
        assert.deepEqual(placeholders(value), placeholders(key), key);
    }
    let keys = 0;
    for (const file of files) {
        const source = ts.createSourceFile(
            file,
            fs.readFileSync(file, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.TSX,
        );
        function visit(node) {
            if (
                ts.isCallExpression(node) &&
                node.expression.getText(source) === 't' &&
                ts.isStringLiteral(node.arguments[0])
            ) {
                const key = node.arguments[0].text.trim();
                assert.ok(Object.hasOwn(english, key), `${file}: ${key}`);
                keys++;
            }
            ts.forEachChild(node, visit);
        }
        visit(source);
    }
    assert.ok(
        keys > 300,
        'Expected the full console and docs to use the dictionary',
    );
});

test('version identifiers remain ungrouped in both languages while counts retain grouping', () => {
    const version = String(2026102900);
    for (const locale of ['zh-CN', 'en']) {
        for (const message of [
            '重新应用版本 {0}？',
            '回退当前版本 {0}，恢复其修改前数据？',
            '海外版本 {0} 已回退，请在发布历史重新应用后继续同步。',
            '最近发布 {0}',
            '总版本 V{0}',
        ]) {
            const text = translate(locale, message, version);
            assert.ok(text.includes('2026102900'), text);
            assert.ok(!text.includes('2,026'), text);
        }
        assert.match(translate(locale, '有 {0} 个数据包待更新', 1234), /1,234/);
    }
});

test('UI translation calls pass version identifiers as strings, never numeric counts', () => {
    for (const directory of ['app/ui', 'app/docs']) {
        for (const name of fs
            .readdirSync(directory)
            .filter((name) => name.endsWith('.tsx'))) {
            const file = path.resolve(directory, name);
            const source = ts.createSourceFile(
                file,
                fs.readFileSync(file, 'utf8'),
                ts.ScriptTarget.Latest,
                true,
                ts.ScriptKind.TSX,
            );
            function visit(node) {
                if (
                    ts.isCallExpression(node) &&
                    node.expression.getText(source) === 't'
                ) {
                    for (const arg of node.arguments.slice(1)) {
                        const text = arg.getText(source);
                        if (
                            /\b(?:\w*version|blocked_by_rollback)\b/i.test(
                                text,
                            ) &&
                            !/\.length\b/.test(text)
                        ) {
                            assert.ok(
                                ts.isCallExpression(arg) &&
                                    arg.expression.getText(source) === 'String',
                                `${file}: version interpolation must be a string: ${text}`,
                            );
                        }
                    }
                }
                ts.forEachChild(node, visit);
            }
            visit(source);
        }
    }
});
