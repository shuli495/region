const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// Exercise the component's event handlers across renders, without a browser or extra dependency.
function mount() {
    const hooks = [];
    let cursor = 0,
        value = '';
    const output = {};
    const releases = [
        { version: 2026102900, title: '印度 海外数据同步', global_version: 3 },
        { version: 2026102800, title: '中国区划同步', global_version: 2 },
    ];
    const code = ts.transpileModule(
        fs.readFileSync('app/ui/VersionSelect.tsx', 'utf8'),
        {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                jsx: ts.JsxEmit.ReactJSX,
                esModuleInterop: true,
            },
        },
    ).outputText;
    vm.runInNewContext(code, {
        exports: output,
        require(name) {
            if (name === 'react')
                return {
                    useId: () => 'versions-test',
                    useEffect: () => {},
                    useRef(initial) {
                        const index = cursor++;
                        return (hooks[index] ||= { current: initial });
                    },
                    useState(initial) {
                        const index = cursor++;
                        if (!(index in hooks)) hooks[index] = initial;
                        return [
                            hooks[index],
                            (next) => {
                                hooks[index] =
                                    typeof next === 'function'
                                        ? next(hooks[index])
                                        : next;
                            },
                        ];
                    },
                };
            if (name === './I18n')
                return { useI18n: () => ({ t: (text) => text }) };
            if (name === './Icon')
                return { __esModule: true, default: () => null };
            return require(name);
        },
    });
    const render = () => {
        cursor = 0;
        return output.default({
            value,
            releases,
            invalid: false,
            onChange: (next) => {
                value = next;
            },
        });
    };
    function elements(node) {
        if (Array.isArray(node)) return node.flatMap(elements);
        if (!node || typeof node !== 'object' || !node.props) return [];
        return [node, ...elements(node.props.children)];
    }
    const byRole = (role) =>
        elements(render()).filter((node) => node.props.role === role);
    const input = () => byRole('combobox')[0];
    const expand = () =>
        elements(render())
            .find((node) => node.type === 'button')
            .props.onClick();
    const key = (key) =>
        input().props.onKeyDown({ key, nativeEvent: {}, preventDefault() {} });
    return {
        render,
        input,
        expand,
        key,
        byRole,
        get value() {
            return value;
        },
    };
}

test('selecting a version never hides other versions when the dropdown is reopened', () => {
    const c = mount();
    c.input().props.onFocus({ currentTarget: { select() {} } });
    assert.equal(c.byRole('option').length, 2);
    c.byRole('option')[0].props.onMouseDown({ preventDefault() {} });
    c.byRole('option')[0].props.onClick();
    assert.equal(c.value, '2026102900');
    assert.equal(c.input().props['aria-expanded'], false);
    c.expand();
    assert.equal(
        c.byRole('option').length,
        2,
        'reopening must not filter by the chosen complete version',
    );
    c.byRole('option')[1].props.onClick();
    assert.equal(c.value, '2026102800');
    c.input().props.onClick();
    assert.equal(c.byRole('option').length, 2);
    c.input().props.onChange({ target: { value: '20261029' } });
    assert.equal(
        c.byRole('option').length,
        1,
        'only actively entered text narrows the list',
    );
    c.byRole('option')[0].props.onClick();
    c.expand();
    assert.equal(
        c.byRole('option').length,
        2,
        'selecting a searched result must also reset the search',
    );
});

test('keyboard selection, escape, outside focus and unlisted version entry remain usable', () => {
    const c = mount();
    c.key('ArrowDown');
    c.key('Enter');
    assert.equal(c.value, '2026102900');
    c.key('ArrowDown');
    c.key('ArrowDown');
    c.key('Enter');
    assert.equal(c.value, '2026102800');
    c.expand();
    c.key('Escape');
    assert.equal(c.input().props['aria-expanded'], false);
    assert.equal(c.value, '2026102800');
    c.input().props.onChange({ target: { value: '2025010100' } });
    assert.equal(c.byRole('option').length, 0);
    assert.equal(
        c.value,
        '2025010100',
        'a manually entered version outside the loaded list is preserved',
    );
    c.render().props.onBlur({
        currentTarget: { contains: () => false },
        relatedTarget: null,
    });
    assert.equal(c.input().props['aria-expanded'], false);
    c.expand();
    assert.equal(c.byRole('option').length, 2);
    assert.equal(
        c.value,
        '2025010100',
        'expanding the menu must not silently clear the applied filter',
    );
});

test('options display their overall version and still select the original subversion', () => {
    const c = mount();
    c.expand();
    function text(node) {
        if (Array.isArray(node)) return node.map(text).join('');
        if (node && typeof node === 'object') return text(node.props?.children);
        return node == null || node === false ? '' : String(node);
    }
    const options = c.byRole('option');
    assert.match(text(options[0]), /2026102900V3/);
    assert.match(text(options[1]), /2026102800V2/);
    options[0].props.onClick();
    assert.equal(c.value, '2026102900');
});
