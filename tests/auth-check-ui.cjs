/* eslint-disable @typescript-eslint/no-require-imports -- Isolated CommonJS component harness. */
const path=require('node:path'),fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),requireAt=require('node:module').createRequire(root+'/package.json'),ts=requireAt('typescript');
const source=fs.readFileSync(root+'/src/app/admin/setup/ShopifyAuthCheck.tsx','utf8');
let count=0;
function fixture(shop='a.myshopify.com',reply=async()=>({ok:true,json:async()=>({ok:true,shop})})){
 const states=[],refs=[],calls=[];let index=0,refIndex=0;const harnessModule={exports:{}};
 const react={useRef(value){return refs[refIndex++]|| (refs[refIndex-1]={current:value})},useState(value){const n=index++;if(!(n in states))states[n]=value;return[states[n],v=>states[n]=v]}};
 const jsx=(type,props)=>({type,props});
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;
 vm.runInNewContext('(function(require,module,exports){'+code+'})',{fetch:async(...args)=>{calls.push(args);return reply(...args)}})(id=>id==='react'?react:id==='next/navigation'?{useSearchParams:()=>new URLSearchParams({shop})}:id==='react/jsx-runtime'?{jsx,jsxs:jsx}:null,harnessModule,harnessModule.exports);
 const walk=(x,type)=>!x||typeof x!=='object'?null:x.type===type?x:Array.isArray(x)?x.map(v=>walk(v,type)).find(Boolean):walk(x.props?.children,type);
 const render=()=>{index=refIndex=0;return harnessModule.exports.default()};
 const all=(x,type)=>!x||typeof x!=='object'?[]:Array.isArray(x)?x.flatMap(v=>all(v,type)):[...(x.type===type?[x]:[]),...all(x.props?.children,type)];return{calls,states,render,button:()=>walk(render(),'button'),namedButton:name=>all(render(),'button').find(b=>b.props.children===name),inputs:()=>all(render(),'input')};
}
async function test(name,fn){await fn();count++;console.log('PASS '+name)}
(async()=>{
 await test('no automatic network request',()=>{const f=fixture();f.render();assert.equal(f.calls.length,0)});
 await test('successful connection uses existing same-origin endpoint',async()=>{const f=fixture();await f.button().props.onClick();assert.equal(f.calls[0][0],'/api/check-scopes?shop=a.myshopify.com');assert.equal(f.calls[0][1].cache,'no-store');assert.equal(f.states[1],'Shopifyとの接続を確認しました。')});
 await test('double click is locked synchronously',async()=>{let done;const f=fixture(undefined,()=>new Promise(r=>done=r));const b=f.button();const first=b.props.onClick();await b.props.onClick();assert.equal(f.calls.length,1);assert(f.button().props.disabled);done({ok:true,json:async()=>({ok:true,shop:'a.myshopify.com'})});await first;assert(!f.button().props.disabled)});
 for(const shop of ['', 'OTHER.myshopify.com','evil.example','a.myshopify.com/path'])await test('invalid shop cannot call API '+shop,async()=>{const f=fixture(shop);assert(f.button().props.disabled);await f.button().props.onClick();assert.equal(f.calls.length,0)});
 await test('401 displays bounded message only',async()=>{const f=fixture('a.myshopify.com',async()=>({ok:false,json:async()=>({error:'SYNTHETIC_PRIVATE_RESPONSE'})}));await f.button().props.onClick();assert(!f.states.join().includes('PRIVATE'));assert.equal(f.calls.length,1)});
 await test('different response shop cannot pass',async()=>{const f=fixture('a.myshopify.com',async()=>({ok:true,json:async()=>({ok:true,shop:'b.myshopify.com'})}));await f.button().props.onClick();assert.notEqual(f.states[1],'Shopifyとの接続を確認しました。')});
 await test('network failure has no retry and releases lock',async()=>{const f=fixture(undefined,async()=>{throw Error('SYNTHETIC_PRIVATE_ERROR')});await f.button().props.onClick();assert.equal(f.calls.length,1);assert(!f.states.join().includes('PRIVATE'));assert(!f.button().props.disabled)});
 await test('invalid JSON handled without raw output',async()=>{const f=fixture(undefined,async()=>({ok:true,json:async()=>{throw Error('SYNTHETIC_PRIVATE_ERROR')}}));await f.button().props.onClick();assert.equal(f.calls.length,1);assert(!f.states.join().includes('PRIVATE'))});
 await test('component never accesses credentials or changes other state',()=>{assert(!/idToken\s*\(|sessionStorage|localStorage|Authorization|console\./.test(source));assert.equal((source.match(/fetch\(/g)||[]).length,2);assert(source.includes('/api/check-scopes?shop='));assert(source.includes('/api/admin/shopify-compatibility'))});
 const success=async()=>({ok:true,json:async()=>({ok:true,requestedVersion:'2026-10',effectiveVersions:['2026-10'],responses:[{status:200}],graphqlError:false,webhooks:{entries:[]}})});
 await test('audit has no automatic request and requires order input',()=>{const f=fixture();assert(f.namedButton('注文互換性を確認').props.disabled);assert.equal(f.calls.length,0)});
 await test('webhook audit calls only fixed read-only endpoint',async()=>{const f=fixture('a.myshopify.com',success);await f.namedButton('Webhook購読を確認').props.onClick();assert.equal(f.calls[0][0],'/api/admin/shopify-compatibility');assert.deepEqual(JSON.parse(f.calls[0][1].body),{shop:'a.myshopify.com',mode:'webhooks'});assert.equal(f.states[2].ok,true)});
 await test('order audit requires explicit manual-reference confirmation',async()=>{const f=fixture('a.myshopify.com',success);f.inputs()[0].props.onChange({target:{value:'100'}});f.inputs()[1].props.onChange({target:{value:'11111111-1111-4111-8111-111111111111'}});assert(f.namedButton('注文互換性を確認').props.disabled);await f.namedButton('注文互換性を確認').props.onClick();assert.equal(f.calls.length,0);f.inputs()[2].props.onChange({target:{checked:true}});await f.namedButton('注文互換性を確認').props.onClick();assert.equal(JSON.parse(f.calls[0][1].body).manualOrderReferenceConfirmed,true)});
 await test('input change clears previous audit and confirmation',async()=>{const f=fixture('a.myshopify.com',success);await f.namedButton('Webhook購読を確認').props.onClick();assert(f.states[2]);f.inputs()[0].props.onChange({target:{value:'101'}});assert.equal(f.states[2],null);f.inputs()[1].props.onChange({target:{value:'another'}});assert.equal(f.states[5],false)});
 await test('audit HTTP failure never renders raw error',async()=>{const f=fixture('a.myshopify.com',async()=>({ok:false,json:async()=>({error:'SYNTHETIC_PRIVATE_ERROR'})}));await f.namedButton('Webhook購読を確認').props.onClick();assert(!f.states.join().includes('PRIVATE'));assert.equal(f.calls.length,1)});
 await test('audit and connection share a synchronous lock',async()=>{let done;const f=fixture('a.myshopify.com',()=>new Promise(r=>done=r));const pending=f.namedButton('Webhook購読を確認').props.onClick();await f.button().props.onClick();assert.equal(f.calls.length,1);assert(f.inputs().every(x=>x.props.disabled));done(await success());await pending});
 console.log('TOTAL '+count);
})().catch(e=>{console.error(e);process.exitCode=1});
