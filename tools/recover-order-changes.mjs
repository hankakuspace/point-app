// Operator CLI. Plan uses a genuinely read-only Firestore transaction, never refreshes tokens.
import {readFileSync} from 'node:fs';
import {readFile,writeFile,realpath} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import {connect,readonlyShopify} from './point-ops-runtime.mjs';
import {shopDomain,digest} from './point-recovery-lib.mjs';
const require=createRequire(import.meta.url),root=fileURLToPath(new URL('../src/lib/',import.meta.url));
function modules(){
 const cache=new Map(),ts=require('typescript');
 const load=name=>{if(cache.has(name))return cache.get(name);const m={exports:{}};cache.set(name,m.exports);
  const code=ts.transpileModule(readFileSync(join(root,name+'.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText;
  vm.runInNewContext('(function(require,module,exports){'+code+'\n})',{process,Buffer,Request,Response,URL,Headers,Date,Error,console:{log(){},warn(){},error(){}}})(id=>id.startsWith('./')?load(id.slice(2)):require(id),m,m.exports);return m.exports;
 };
 return {...load('orderPointAdjustment'),...load('orderPointSnapshot'),...load('orderPointReversalTransaction')};
}
const version=s=>s.exists?[s.updateTime.seconds,s.updateTime.nanoseconds]:null;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function guarded(db,{readOnly=false,expected,observed={}}={}){
 return {doc:path=>db.doc(path),collection:name=>db.collection(name),runTransaction:fn=>db.runTransaction(async native=>{
  const seen=new Set();
  const tx={get:async ref=>{
   if(!ref.path)throw Error('DOCUMENT_READ_REQUIRED');
   const s=await native.get(ref),v=version(s);seen.add(ref.path);
   if(expected&&(!Object.hasOwn(expected,ref.path)||!same(v,expected[ref.path])))throw Error('REVIEWED_STATE_CHANGED');
   observed[ref.path]=v;return s;
  }};
  for(const name of ['set','update','create','delete'])tx[name]=(...args)=>{if(!readOnly)native[name](...args);return tx};
  const result=await fn(tx);
  if(expected&&Object.keys(expected).some(p=>!seen.has(p)))throw Error('REVIEWED_READ_SET_CHANGED');
  return result;
 },readOnly?{readOnly:true}:undefined)};
}
export async function prepareChange(db,api,identity,{engine=modules()}={}){
 const pending=await db.collection('point_logs').doc(engine.pendingOrderChangeId(identity)).get(),p=pending.data();
 if(!p||p.type!=='pending'||p.points!==0||p.shop!==identity.shop||p.orderId!==identity.orderId||p.redactedAt||!['pending','resolved'].includes(p.status)||
   (p.customerId&&String(p.customerId)!==identity.customerId))throw Error('PENDING_REPLAY_CONFLICT');
 const purchase=await db.collection('point_logs').doc('purchase_'+identity.orderId).get(),terms=purchase.data()?.orderAdjustment?.purchaseConditions;
 if(!terms)throw Error('PURCHASE_CONDITIONS_REVIEW');
 const edit=[...(p.replayPayload?.changes||[])].filter(c=>c.topic==='orders/edited'&&Number.isFinite(Date.parse(c.updatedAt))).sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt))[0];
 const topic=edit?'orders/edited':'orders/updated',snapshot=await engine.fetchOrderPointSnapshot(api,identity,terms,topic,edit?.updatedAt,true);
 const versions={};
 const apply=snapshot.cancelled||snapshot.fullyRefunded||snapshot.reversalEvidence?.discounts.length?engine.applyOrderPointReversal:engine.applyOrderPointSnapshot;
 const result=await apply(guarded(db,{readOnly:true,observed:versions}),identity,snapshot,topic,{reviewedRecovery:true});
 // Ensure the evidence used before the read-only transaction has not changed.
 if(!same(versions[pending.ref.path],version(pending))||!same(versions[purchase.ref.path],version(purchase)))throw Error('PREVIEW_CHANGED_REPLAN');
 return {version:1,identity,topic,snapshot,versions,result};
}
export async function executeChange(db,api,approved,{engine=modules()}={}){
 const latest=await prepareChange(db,api,approved.identity,{engine});
 const comparable=p=>({...p,snapshot:{...p.snapshot,fetchedAt:null}});
 if(digest(comparable(latest))!==digest(comparable(approved)))throw Error('REVIEWED_PLAN_CHANGED');
 if(!['apply','noop'].includes(latest.result.status))throw Error('PLAN_NOT_EXECUTABLE');
 const apply=latest.snapshot.cancelled||latest.snapshot.fullyRefunded||latest.snapshot.reversalEvidence?.discounts.length?engine.applyOrderPointReversal:engine.applyOrderPointSnapshot;
 return apply(guarded(db,{expected:latest.versions}),latest.identity,latest.snapshot,latest.topic,{reviewedRecovery:true});
}
// Private plan files retain reviewed identities; console receipts contain only counters/codes.
function publicResult(result){
 const safe={};for(const key of ['status','code','delta','purchaseDelta','returnDelta','purchaseTargetPoints','targetPoints','appliedPoints','unrecoveredPoints','balanceAfter','preserveChange','pendingReturnReason'])if(Object.hasOwn(result,key))safe[key]=result[key];
 if(Array.isArray(result.returnTargets))safe.returnCount=result.returnTargets.length;
 return safe;
}
export async function runChangeRecovery(args,{db,api}){
 const value=k=>{const i=args.indexOf(k);if(i<0||!args[i+1]||args[i+1].startsWith('--'))throw Error('MISSING_ARGUMENT');return args[i+1]};
 const mode=args[0];if(!['plan','replay'].includes(mode))throw Error('USAGE_plan_replay');
 const identity={shop:shopDomain(value('--shop')),orderId:value('--order'),customerId:value('--customer'),customerDocId:value('--customer-doc')};
 if(!/^[1-9][0-9]*$/.test(identity.orderId)||!/^[1-9][0-9]*$/.test(identity.customerId)||!identity.customerDocId||identity.customerDocId.includes('/'))throw Error('INVALID_IDENTITY');
 if(mode==='plan'){
  const out=resolve(value('--out')),parent=await realpath(dirname(out)),project=await realpath(fileURLToPath(new URL('../../',import.meta.url))),repo=await realpath(fileURLToPath(new URL('../',import.meta.url)));
  if(!parent.startsWith(project+'/')||parent===repo||parent.startsWith(repo+'/'))throw Error('PRIVATE_PROJECT_OUTPUT_REQUIRED');
  const plan=await prepareChange(db,api,identity);await writeFile(out,JSON.stringify(plan,null,2)+'\n',{flag:'wx',mode:0o600});
  return {readOnly:true,sha256:digest(plan),result:publicResult(plan.result)};
 }
 if(!args.includes('--execute'))throw Error('EXECUTE_REQUIRED');
 const plan=JSON.parse(await readFile(value('--plan'),'utf8'));
 if(plan.version!==1||digest(plan)!==value('--approve-sha256')||digest(plan.identity)!==digest(identity))throw Error('PLAN_APPROVAL_MISMATCH');
 return publicResult(await executeChange(db,api,plan));
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 let db;try{const args=process.argv.slice(2);if(!['plan','replay'].includes(args[0]))throw Error('USAGE');
 if(args[0]==='replay'&&!args.includes('--execute'))throw Error('EXECUTE_REQUIRED');
 db=connect(args,{write:args[0]==='replay'});const shop=shopDomain(args[args.indexOf('--shop')+1]);
 console.log(JSON.stringify(await runChangeRecovery(args,{db,api:await readonlyShopify(db,shop)})));
 }catch{console.error('Order change recovery stopped safely. Review authentication, ownership, calculation evidence and approved plan. No credentials emitted.');process.exitCode=1}finally{if(db)await db.terminate()}
}
