const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function mountModals() {
    const cleanups = [], scrolls = [];
    const body = {style:{position:'',top:'',width:''}};
    const root = {style:{overflow:''}};
    const rect = {left:100,right:500,top:100,bottom:500};
    const dialog = {showModal(){},close(){},getBoundingClientRect:()=>rect};
    const source = fs.readFileSync('app/ui/Modal.tsx','utf8');
    const code = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
    const output = {};
    vm.runInNewContext(code, {
        exports:output,
        document:{body,documentElement:root},
        window:{scrollY:240,scrollTo:(...args)=>scrolls.push(args)},
        require(name) {
            if (name === 'react') return {useRef:initial=>({current:initial===null?dialog:initial}),useEffect:fn=>cleanups.push(fn())};
            if (name === 'react/jsx-runtime') return {jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props})};
            return {};
        },
    });
    return {Modal:output.default,body,root,cleanups,scrolls,dialog};
}

test('modal backdrop closes only on a complete outside click and respects busy state', () => {
    const {Modal,dialog} = mountModals();
    let closed=0;
    const {props} = Modal({close:()=>closed++,busy:false,label:'settings'});
    const outside={target:dialog,currentTarget:dialog,clientX:50,clientY:50};
    const padding={...outside,clientX:120,clientY:120};
    const inside={...padding,target:{}};
    props.onPointerDown(outside);props.onClick(outside);
    assert.equal(closed,1);
    props.onPointerDown(inside);props.onClick(outside);
    props.onPointerDown(padding);props.onClick(padding);
    assert.equal(closed,1);
    const busy=Modal({close:()=>closed++,busy:true,label:'settings'}).props;
    busy.onPointerDown(outside);busy.onClick(outside);
    assert.equal(closed,1);
});

test('nested modals lock background scrolling and restore the original position after the last close', () => {
    const {Modal,body,root,cleanups,scrolls} = mountModals();
    Modal({close(){},busy:false,label:'first'});
    Modal({close(){},busy:false,label:'second'});
    assert.equal(body.style.position,'fixed');
    assert.equal(body.style.top,'-240px');
    assert.equal(root.style.overflow,'hidden');
    cleanups[0]();
    assert.equal(body.style.position,'fixed');
    assert.equal(scrolls.length,0);
    cleanups[1]();
    assert.equal(body.style.position,'');
    assert.equal(root.style.overflow,'');
    assert.deepEqual(scrolls,[[0,240]]);
});
