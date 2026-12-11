// No calls are made unless invoked. Writes require explicit target and compare-and-set.
import {writeFile,realpath} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {digest} from './point-recovery-lib.mjs';
import {connect} from './point-ops-runtime.mjs';
const args=process.argv.slice(2),action=args[0];
let db;
try{
 if(!['status','pause','resume'].includes(action))throw Error('USAGE_status_pause_resume');
 const write=action!=='status';db=connect(args,{write});
 const ref=db.doc('settings/default');
 if(!write){const s=await ref.get();console.log(JSON.stringify({paused:s.data()?.pointUpdatesPaused??false,readOnly:true}))}
 else{
  if(!args.includes('--execute'))throw Error('EXECUTE_REQUIRED');
  let receiptPath;
  if(action==='pause'){
   const at=args.indexOf('--out');if(at<0)throw Error('PAUSE_RECEIPT_REQUIRED');receiptPath=resolve(args[at+1]);
   const parent=await realpath(dirname(receiptPath));if(!parent.startsWith('/Users/Yuichi_Horie/Codex/point-man-emergency-fix-20261210/')||parent.includes('/repo'))throw Error('PRIVATE_ARTIFACT_REQUIRED');
   // Reserve the receipt before changing control state; an existing file is never overwritten.
   await writeFile(receiptPath,JSON.stringify({incomplete:true})+'\n',{flag:'wx',mode:0o600});
  }
  const pauseRequestedAt=new Date().toISOString();
  const expected=action==='pause'?false:true;
  const settings=await db.runTransaction(async tx=>{
   const s=await tx.get(ref);if((s.data()?.pointUpdatesPaused??false)!==expected)throw Error('CONTROL_STATE_CHANGED');
   const all=await tx.get(db.collection('settings'));const hashes={};
   for(const doc of all.docs){const data={...doc.data()};delete data.pointUpdatesPaused;hashes[doc.id]=digest(data)}
   tx.set(ref,{pointUpdatesPaused:!expected},{merge:true});return hashes;
  });
  if(receiptPath)await writeFile(receiptPath,JSON.stringify({version:1,pauseRequestedAt,pauseConfirmedAt:new Date().toISOString(),settings},null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify({paused:!expected,scope:'all-stores',note:'admitted external calls may still finish; financial commits are fenced'}));
 }
}catch{console.error('Point update control failed; check explicit target, action and expected state. No credential values are emitted.');process.exitCode=1}finally{if(db)await db.terminate()}
