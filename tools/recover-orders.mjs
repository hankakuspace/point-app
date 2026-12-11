import {readFile,writeFile,realpath} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {connect,readonlyShopify,paidHandler} from './point-ops-runtime.mjs';
import {shopDomain,digest,collectOrders,classify,orderPayload} from './point-recovery-lib.mjs';
export async function runRecovery(args,{db,api}) {
 const value=k=>args[args.indexOf(k)+1],has=k=>args.includes(k),mode=args[0];
 if(!['plan','capture','replay'].includes(mode))throw Error('USAGE_plan_capture_replay');
 const shop=shopDomain(value('--shop'));
 if(mode!=='plan'&&!has('--execute'))throw Error('EXECUTE_REQUIRED');
 if(mode==='plan'){
  if(!has('--from')||!has('--to')||!has('--out'))throw Error('WINDOW_AND_OUTPUT_REQUIRED');
  const path=resolve(value('--out')),parent=await realpath(dirname(path));
  if(!parent.startsWith('/Users/Yuichi_Horie/Codex/point-man-emergency-fix-20261210/')||parent.includes('/repo'))throw Error('OUTPUT_MUST_BE_PRIVATE_PROJECT_ARTIFACT');
  const orders=await collectOrders(api,value('--from'),value('--to'));
  const shopSettings=(await db.doc('settings/'+shop).get()).data(),defaults=(await db.doc('settings/default').get()).data()||{};
  const defaultCalculationSettings={...defaults};delete defaultCalculationSettings.pointUpdatesPaused;
  const settingsHash=digest(shopSettings||defaultCalculationSettings),rows=[];
  for(const order of orders){const state=await classify(db,shop,order);rows.push({...state,orderUpdatedAt:order.updatedAt,orderProcessedAt:order.processedAt,payload:state.state==='missing'?orderPayload(order):null})}
  const plan={version:1,shop,from:value('--from'),to:value('--to'),createdAt:new Date().toISOString(),settingsHash,rows};
  await writeFile(path,JSON.stringify(plan,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({readOnly:true,orders:rows.length,sha256:digest(plan),counts:rows.reduce((a,x)=>(a[x.state]=(a[x.state]||0)+1,a),{})}));
 }else if(mode==='capture'){
  if(!has('--plan')||!has('--approve-sha256')||!has('--confirm-settings-sha256')||!has('--order')||!has('--pause-receipt'))throw Error('REVIEWED_PLAN_AND_ORDER_REQUIRED');
  const plan=JSON.parse(await readFile(value('--plan'),'utf8'));
  if(plan.version!==1||plan.shop!==shop||digest(plan)!==value('--approve-sha256')||plan.settingsHash!==value('--confirm-settings-sha256'))throw Error('PLAN_APPROVAL_MISMATCH');
  const receipt=JSON.parse(await readFile(value('--pause-receipt'),'utf8'));
  const row=plan.rows.find(x=>x.id===value('--order'));if(row?.state!=='missing'||!row.payload)throw Error('ORDER_NOT_CAPTURE_CANDIDATE');
  if(receipt.version!==1||receipt.incomplete||!Number.isFinite(Date.parse(receipt.pauseConfirmedAt))||!Number.isFinite(Date.parse(row.orderProcessedAt))||Date.parse(row.orderProcessedAt)<Date.parse(receipt.pauseConfirmedAt)||(receipt.settings?.[shop]||receipt.settings?.default)!==plan.settingsHash)throw Error('HISTORICAL_SETTINGS_REVIEW_REQUIRED');
  const settings=(await db.doc('settings/'+shop).get()).data(),defaults=(await db.doc('settings/default').get()).data()||{};
  const {pointUpdatesPaused,...calculationSettings}=defaults;
  if((settings||calculationSettings).excludedTags?.length)throw Error('HISTORICAL_PRODUCT_TAG_REVIEW_REQUIRED');
  if(pointUpdatesPaused!==true||digest(settings||calculationSettings)!==plan.settingsHash)throw Error('PAUSE_OR_SETTINGS_CHANGED');
  // Re-query the same outage window. Abort if edited/refunded/changed since review.
  const latest=(await collectOrders(api,plan.from,plan.to)).find(x=>String(x.legacyResourceId)===row.id);
  if(!latest||latest.updatedAt!==row.orderUpdatedAt||digest(orderPayload(latest))!==digest(row.payload)||(await classify(db,shop,latest)).state!=='missing')throw Error('ORDER_STATE_CHANGED_REPLAN');
  const result=await paidHandler(db,api,{preserveOnly:true})(shop,row.payload);
  if(!result.pending)throw Error('EXPECTED_DURABLE_PENDING');
  console.log(JSON.stringify({captured:true,orderId:row.id,points:0}));
 }else{
  if(!has('--order'))throw Error('SINGLE_ORDER_REQUIRED');
  const id=value('--order');if(!/^[1-9][0-9]*$/.test(id))throw Error('INVALID_ORDER');
  const s=await db.doc(`point_logs/pending_purchase_${shop}_${id}`).get(),data=s.data();
  if(!s.exists||data.shop!==shop||data.orderId!==id||data.type!=='pending'||data.redactedAt||data.points!==0)throw Error('PENDING_NOT_ELIGIBLE');
  if(data.status==='resolved'){console.log(JSON.stringify({skipped:true,reason:'already_resolved'}))}
  else{
   if(data.status!=='pending'||!data.replayPayload||!Number.isFinite(data.calculationContext?.pointRate)||!Number.isFinite(data.calculationContext?.originalCalculationBase))throw Error('CALCULATION_REVIEW_REQUIRED');
   if((await db.doc('settings/default').get()).data()?.pointUpdatesPaused!==false)throw Error('EXPLICIT_RESUME_REQUIRED');
   // Never replay a subsequently edited/refunded/cancelled order without a separate specification.
   const latest=await api('query RecoveryOrder($id:ID!){order(id:$id){legacyResourceId edited cancelledAt displayFinancialStatus}}',{id:'gid://shopify/Order/'+id});
   if(!latest.order||latest.order.edited||latest.order.cancelledAt||latest.order.displayFinancialStatus!=='PAID')throw Error('ORDER_CHANGED_MANUAL_REVIEW');
   const payload={...data.replayPayload,email:data.email||undefined};
   if(String(payload.id)!==id||String(payload.customer?.id||'')!==String(data.customerId||''))throw Error('PENDING_IDENTITY_MISMATCH');
   const result=await paidHandler(db,api)(shop,payload);
   if(result.pending)throw Error('PAUSED_AGAIN_PENDING_RETAINED');
   console.log(JSON.stringify({processed:true,orderId:id,added:result.added||0,skipped:result.skipped||false}));
  }
 }
}
if(process.argv[1] && (await import('node:url')).pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 let db;try{
  const args=process.argv.slice(2),mode=args[0],shop=shopDomain(args[args.indexOf('--shop')+1]);
  if(!['plan','capture','replay'].includes(mode))throw Error('USAGE');
  if(mode!=='plan'&&!args.includes('--execute'))throw Error('EXECUTE_REQUIRED');
  db=connect(args,{write:mode!=='plan'});const api=await readonlyShopify(db,shop);
  await runRecovery(args,{db,api});
 }catch{console.error('Order recovery failed safely. Review target, token validity, approved plan, pause state and order/ownership/calculation evidence. No tokens or payloads emitted.');process.exitCode=1}finally{if(db)await db.terminate()}
}
