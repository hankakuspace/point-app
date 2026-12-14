// Read-only operational inventory. Never refreshes tokens or writes data.
import { initializeApp, cert, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
(async()=>{
 const emulator=process.env.FIRESTORE_EMULATOR_HOST;
 const project=process.env.FIREBASE_PROJECT_ID||(emulator?'demo-pointman-final-validation':'');
 if(emulator&&(!project.startsWith('demo-')||emulator!=='127.0.0.1:8787'))throw Error('UNSAFE_EMULATOR_TARGET');
 if(!emulator&&(!process.argv.includes('--production-read-only')||project!=='point-app-1bb1d'))throw Error('EXPLICIT_READ_ONLY_TARGET_REQUIRED');
 let options={projectId:project};
 if(!emulator&&process.argv.includes('--adc'))options.credential=applicationDefault();
 else if(!emulator){const clientEmail=process.env.FIREBASE_CLIENT_EMAIL,privateKey=process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g,'\n');if(!clientEmail||!privateKey)throw Error('MISSING_EXISTING_SERVER_ENV');options.credential=cert({projectId:project,clientEmail,privateKey})}
 const db=getFirestore(initializeApp(options,'pending-readonly'));
 const reason=process.argv.includes('--order-changes')?'pending_order_change':'pending_purchase';
 const rows=[];let cursor=null,resolved=0,complete=false;
 for(let page=0;page<100;page++){
  let q=db.collection('point_logs').where('reason','==',reason).select('shop','customerId','orderId','status','errorCode','timestamp').limit(200);
  if(cursor)q=q.startAfter(cursor);
  const snap=await q.get();
  for(const d of snap.docs){const v=d.data();if(v.status==='pending')rows.push({id:d.id,...v});else resolved++}
  if(snap.size<200){complete=true;break}cursor=snap.docs[snap.docs.length-1];
 }
 console.log(JSON.stringify({project,readOnly:true,pendingCount:rows.length,resolvedCount:resolved,complete,rows},null,2));await db.terminate();
})().catch(()=>{console.error('Pending inventory failed. Check approved target and existing server environment; no writes were attempted.');process.exitCode=1});
