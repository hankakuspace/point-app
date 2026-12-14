/* eslint-disable @typescript-eslint/no-require-imports -- Isolated CommonJS component harness. */
const path=require('node:path'),fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),requireAt=require('node:module').createRequire(root+'/package.json'),ts=requireAt('typescript');
const source=fs.readFileSync(root+'/src/app/admin/setup/ShopifyAuthCheck.tsx','utf8');
let count=0;
function fixture(shop='a.myshopify.com',reply=async()=>({ok:true,json:async()=>({ok:true,shop})})){
 const states=[],refs=[],calls=[];let index=0,refIndex=0;const module={exports:{}};
 const react={useRef(value){return refs[refIndex++]|| (refs[refIndex-1]={current:value})},useState(value){const n=index++;if(!(n in states))states[n]=value;return[states[n],v=>states[n]=v]}};
 const jsx=(type,props)=>({type,props});
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;
 vm.runInNewContext('(function(require,module,exports){'+code+'})',{fetch:async(...args)=>{calls.push(args);return reply(...args)}})(id=>id==='react'?react:id==='next/navigation'?{useSearchParams:()=>new URLSearchParams({shop})}:id==='react/jsx-runtime'?{jsx,jsxs:jsx}:null,module,module.exports);
 const walk=(x,type)=>!x||typeof x!=='object'?null:x.type===type?x:Array.isArray(x)?x.map(v=>walk(v,type)).find(Boolean):walk(x.props?.children,type);
 const render=()=>{index=refIndex=0;return module.exports.default()};
 return{calls,states,render,button:()=>walk(render(),'button')};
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
 await test('component never accesses credentials or changes other state',()=>{assert(!/idToken\s*\(|sessionStorage|localStorage|Authorization|console\./.test(source));assert.equal((source.match(/fetch\(/g)||[]).length,1)});
 console.log('TOTAL '+count);
})().catch(e=>{console.error(e);process.exitCode=1});
