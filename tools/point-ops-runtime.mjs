import {initializeApp,cert,applicationDefault} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import {shopDomain} from './point-recovery-lib.mjs';
const require=createRequire(import.meta.url);
export function connect(args,{write=false}={}){
 const emulator=process.env.FIRESTORE_EMULATOR_HOST,project=process.env.FIREBASE_PROJECT_ID;
 if(emulator){if(emulator!=='127.0.0.1:8787'||!project?.startsWith('demo-')||process.env.GOOGLE_APPLICATION_CREDENTIALS)throw Error('UNSAFE_EMULATOR')}
 else if(project!=='point-app-1bb1d'||!args.includes(write?'--production-write-approved':'--production-read-only'))throw Error('EXPLICIT_TARGET_REQUIRED');
 let options={projectId:project};
 if(!emulator)options.credential=args.includes('--adc')?applicationDefault():cert({projectId:project,clientEmail:process.env.FIREBASE_CLIENT_EMAIL,privateKey:process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g,'\n')});
 return getFirestore(initializeApp(options,'point-ops-'+process.pid));
}
export async function readonlyShopify(db,shop,{onResponse}={}){
 shopDomain(shop);const d=(await db.doc('shops/'+shop).get()).data();
 if(!d?.accessToken)throw Error('MISSING_EXISTING_TOKEN');
 if(d.accessTokenExpiresAt&&(!Number.isFinite(Date.parse(d.accessTokenExpiresAt))||Date.parse(d.accessTokenExpiresAt)<=Date.now()+300000))throw Error('TOKEN_EXPIRED_NORMAL_AUTH_REQUIRED');
 const token=d.accessToken;
 return async(query,variables)=>{
  if(!/^\s*query\b/.test(query))throw Error('READ_ONLY_SHOPIFY_QUERY_REQUIRED');
  for(let attempt=0;attempt<4;attempt++){
   const response=await fetch(`https://${shop}/admin/api/2026-10/graphql.json`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{'Content-Type':'application/json','X-Shopify-Access-Token':token},body:JSON.stringify({query,variables})});
   onResponse?.({requestedVersion:'2026-10',effectiveVersion:response.headers.get('x-shopify-api-version'),httpStatus:response.status});
   if(response.status===429){await new Promise(r=>setTimeout(r,1000*(attempt+1)));continue}
   if(!response.ok)throw Error('SHOPIFY_HTTP_'+response.status);
   const body=await response.json();
   if(body.errors?.some(e=>e.extensions?.code==='THROTTLED')){await new Promise(r=>setTimeout(r,1000*(attempt+1)));continue}
   if(body.errors||!body.data)throw Error('SHOPIFY_QUERY_FAILED');return body.data;
  }throw Error('SHOPIFY_THROTTLED');
 };
}
export function paidHandler(db,queryAPI,{preserveOnly=false}={}){
 const ts=require('typescript'),cache=new Map();
 const load=rel=>{
  if(cache.has(rel))return cache.get(rel);
  const mod={exports:{}};const text=readFileSync(fileURLToPath(new URL('../src/'+rel,import.meta.url)),'utf8');
  const compiled=ts.transpileModule(text,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText;
  const req=id=>{
   if(id==='@/lib/firebaseAdmin')return {db:{doc:path=>db.collection(path.slice(0,path.indexOf("/"))).doc(path.slice(path.indexOf("/")+1)),collection:name=>db.collection(name),runTransaction:fn=>db.runTransaction(async tx=>await fn(tx))}};
   if(id==='@/lib/shopify')return {callShopifyAdminAPI:(query,variables)=>queryAPI('query '+query.replace(/^\s*query\s*/,''),variables)};
   if(id==='@/lib/pointUpdateControl'&&preserveOnly){const control=load('lib/pointUpdateControl.ts');return {...control,assertPointUpdatesActive:async(tx,store)=>{await control.assertPointUpdatesActive(tx,store);throw new Error('POINT_UPDATES_PAUSED')}};}
   if(id.startsWith('@/'))return load(id.slice(2)+'.ts');
   if(id.startsWith('./'))return load('lib/'+id.slice(2)+'.ts');
   return require(id);
  };
  vm.runInNewContext('(function(require,module,exports){'+compiled+'\n})',{process,Buffer,Request,Response,URL,Headers,Error,console:{log(){},warn(){},error(){}},setTimeout})(req,mod,mod.exports);cache.set(rel,mod.exports);return mod.exports;
 };
 const route=load('app/api/webhooks/orders/paid/route.ts');
 return async(shop,payload)=>{
  if(!process.env.SHOPIFY_API_SECRET)throw Error('EXISTING_APP_SECRET_REQUIRED');
  const body=JSON.stringify(payload),signature=createHmac('sha256',process.env.SHOPIFY_API_SECRET).update(body).digest('base64');
  const response=await route.POST(new Request('https://local-operation.invalid/paid',{method:'POST',body,headers:{'x-shopify-shop-domain':shopDomain(shop),'x-shopify-hmac-sha256':signature}}));
  const data=await response.json();if(!response.ok)throw Error('PURCHASE_PROCESSING_FAILED');return data;
 };
}
