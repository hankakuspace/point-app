import type { Firestore } from "firebase-admin/firestore";
import { canonicalOrderHash, type OrderIdentity, type OrderSnapshot, type ManualReceipt } from "./orderPointRecalculation";
import { adjustmentHistoryId, preserveOrderChange, pendingOrderChangeId, type OrderAdjustmentState } from "./orderPointAdjustment";
import { planOrderPointReversal, type RedemptionEvidence, type ReversalPlan } from "./orderPointReversal";

export type ReversalState = { version: 1; purchaseTargetPoints: number; unrecoveredPoints: number; returnedUsePoints: number;
  redemptionLinks: { redemptionId: string; useLogId: string; usedPoints: number; returnedPoints: number }[] };
const hash = canonicalOrderHash;
export function pointReturnHistoryId(id: OrderIdentity, redemptionId: string, revision: number, at: string,
  snapshotHash: string, before: number, target: number) {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(id.shop) || !/^[1-9][0-9]*$/.test(id.orderId) ||
      !redemptionId || redemptionId.includes("/") || !Number.isSafeInteger(revision) || revision < 1 ||
      !Number.isFinite(Date.parse(at)) || !/^[a-f0-9]{64}$/.test(snapshotHash) ||
      !Number.isSafeInteger(before) || !Number.isSafeInteger(target) || before < 0 || target < before) throw Error("RETURN_IDENTITY_INVALID");
  return "point_return_" + hash([id.shop, id.orderId, redemptionId, revision, new Date(at).toISOString(), snapshotHash, before, target]);
}
const sameVersion = (a: FirebaseFirestore.DocumentSnapshot, b: FirebaseFirestore.DocumentSnapshot) =>
  a.exists === b.exists && a.updateTime?.seconds === b.updateTime?.seconds && a.updateTime?.nanoseconds === b.updateTime?.nanoseconds;

// Snapshot/API work is finished before entering this function. SDK retries only
// read/write Firestore. Existing redemption status is never changed to issued.
export async function applyOrderPointReversal(db: Firestore, id: OrderIdentity, snapshot: OrderSnapshot, topic: string, options: { reviewedRecovery?: boolean } = {}): Promise<ReversalPlan> {
  if (!id.customerDocId || id.customerDocId.includes("/") || !/^[1-9][0-9]*$/.test(id.orderId)) throw Error("ORDER_IDENTITY_CONFLICT");
  const customerRef = db.doc("customers/" + id.customerDocId), purchaseRef = db.doc("point_logs/purchase_" + id.orderId);
  const pendingRef = db.doc("point_logs/" + pendingOrderChangeId(id));
  const change = { topic, updatedAt: snapshot.updatedAt, fingerprint: hash({ ...snapshot, fetchedAt: null }) };
  for (let attempt = 0; attempt < 5; attempt++) {
    const customerBefore = await customerRef.get(), purchaseBefore = await purchaseRef.get();
    const byCustomer = await db.collection("point_logs").where("customerId", "==", id.customerDocId).get();
    const byDocument = await db.collection("point_logs").where("customerDocId", "==", id.customerDocId).get();
    const logs = { docs: [...new Map([...byCustomer.docs,...byDocument.docs].map(d=>[d.id,d])).values()] };
    const redemptions = await db.collection("point_redemptions").where("orderId", "==", id.orderId).get();
    const scope = purchaseBefore.data()?.orderAdjustment?.manualLinks?.length
      ? await db.collection("point_logs").where("shop", "==", id.shop).limit(501).get() : null;
    try { return await db.runTransaction(async tx => {
      const customer = await tx.get(customerRef), purchase = await tx.get(purchaseRef);
      if (!sameVersion(customer, customerBefore) || !sameVersion(purchase, purchaseBefore)) throw Error("REVERSAL_PREFLIGHT_CHANGED");
      const settings = await tx.get(db.doc("settings/default")), pending = await tx.get(pendingRef);
      if (pending.data()?.redactedAt) throw Error("PENDING_REDACTED");
      const saved = purchase.data(), state = saved?.orderAdjustment as (OrderAdjustmentState & { reversal?: ReversalState }) | undefined;
      const reject = (code: string): ReversalPlan => ({ status: "hold", code, purchaseDelta: 0, returnDelta: 0, returnTargets: [], unrecoveredPoints: 0 });
      let early: ReversalPlan | undefined;
      if (!purchase.exists || saved?.shop !== id.shop || saved.orderId !== id.orderId ||
          String(saved.customerDocId || saved.customerId) !== id.customerDocId ||
          (saved.customerDocId && String(saved.customerId) !== id.customerId)) early = reject("PURCHASE_IDENTITY_CONFLICT");
      else if (!state || state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
          !Array.isArray(state.manualLinks) || !Number.isSafeInteger(state.appliedPoints)) early = reject("PURCHASE_CONDITIONS_REVIEW");
      const pendingChanges: { updatedAt: string }[] = pending.data()?.replayPayload?.changes || [];
      if (!early && pendingChanges.some(c => Number.isFinite(Date.parse(c.updatedAt)) && Date.parse(c.updatedAt) > Date.parse(snapshot.updatedAt))) early = reject("NEWER_PENDING_CHANGE");
      if (!early && state?.reversal && (state.reversal.version!==1 || !Array.isArray(state.reversal.redemptionLinks) ||
          new Set(state.reversal.redemptionLinks.map(l=>l.redemptionId)).size!==state.reversal.redemptionLinks.length ||
          state.reversal.redemptionLinks.some(l=>!Number.isSafeInteger(l.usedPoints)||l.usedPoints<=0||!Number.isSafeInteger(l.returnedPoints)||l.returnedPoints<0||l.returnedPoints>l.usedPoints) ||
          !Number.isSafeInteger(state.reversal.returnedUsePoints) || state.reversal.returnedUsePoints<0 ||
          !Number.isSafeInteger(state.reversal.unrecoveredPoints) || state.reversal.unrecoveredPoints<0 ||
          state.reversal.redemptionLinks.reduce((n,l)=>n+l.returnedPoints,0)!==state.reversal.returnedUsePoints)) early=reject("REVERSAL_STATE_REVIEW");
      // Once a shortfall is recorded, automatic webhook delivery must never collect it
      // from later earnings. Only the reviewed, version-locked CLI recovery opts in.
      if (!early && state?.reversal && state.reversal.unrecoveredPoints>0 && options.reviewedRecovery!==true) early=reject("UNRECOVERED_POINTS_REVIEW");
      const receipts: ManualReceipt[] = [];
      if (!early && state!.manualLinks.length) {
        if (!scope || scope.size > 500) early = reject("MANUAL_ASSOCIATION_SCOPE_REVIEW");
        else {
          for (const doc of scope.docs) if (!sameVersion(await tx.get(doc.ref), doc)) throw Error("REVERSAL_PREFLIGHT_CHANGED");
          for (const link of state!.manualLinks) {
            if (!link.logId || link.logId.includes("/")) { early = reject("MANUAL_ASSOCIATION_REVIEW"); break; }
            if (scope.docs.some(d=>d.id!==purchase.id && d.data().orderAdjustment?.manualLinks?.some((v: {logId:string})=>v.logId===link.logId))) { early = reject("MANUAL_LINK_USED_BY_ANOTHER_ORDER"); break; }
            const r = await tx.get(db.doc("point_logs/" + link.logId));
            if (r.exists) receipts.push({ id: r.id, ...r.data() } as ManualReceipt);
          }
        }
      }
      const actual: RedemptionEvidence[] = [];
      const relevant = redemptions.docs.filter(d=>d.data().shop===id.shop);
      const useLogs = logs.docs.filter(d=>d.data().reason==="point_use" && String(d.data().orderId)===id.orderId && d.data().shop===id.shop);
      for (const doc of relevant) {
        const r = await tx.get(doc.ref); if (!sameVersion(r, doc)) throw Error("REVERSAL_PREFLIGHT_CHANGED");
        const v = r.data()!, useLogId = `point_use_${id.orderId}_${doc.id}`;
        const use = await tx.get(db.doc("point_logs/" + useLogId));
        const previous = Array.isArray(state?.reversal?.redemptionLinks) ? state.reversal.redemptionLinks.find(l=>l.redemptionId===doc.id) : undefined;
        const returns = logs.docs.filter(l=>l.id.startsWith("point_return_") && l.data().orderId===id.orderId && l.data().discountCode===doc.id && l.data().shop===id.shop);
        for (const receipt of returns) if (!sameVersion(await tx.get(receipt.ref), receipt)) throw Error("REVERSAL_PREFLIGHT_CHANGED");
        const returned = returns.reduce((n,l)=>n+Number(l.data().points),0);
        const allocation = snapshot.reversalEvidence?.discounts.find(x=>x.redemptionId===doc.id);
        actual.push({ redemptionId:doc.id,shop:v.shop,orderId:String(v.orderId),customerDocId:String(v.customerId),status:v.status,
          usedPoints:v.points,returnedPoints:previous?.returnedPoints??0,
          returnReceiptsVerified:returned===(previous?.returnedPoints??0) && returns.every(l=>/^point_return_[a-f0-9]{64}$/.test(l.id) && l.data().type==="add" && l.data().reasonCode==="point_return" && Number.isSafeInteger(l.data().points) && l.data().points>0 && l.data().customerDocId===id.customerDocId) &&
            (!previous || (previous.useLogId===useLogId && previous.usedPoints===v.points)),
          useReceipt:{id:useLogId,...use.data()} as RedemptionEvidence["useReceipt"],
          originalDiscountAmount:allocation?.originalDiscountAmount??0,refundedDiscountAmount:allocation?.refundedDiscountAmount??0,
          allocationVerified:allocation?.allocationVerified===true });
      }
      if (!early && logs.docs.some(d=>(d.data().reasonCode==="admin_edit" || d.data().reason==="admin_edit") && !state!.manualLinks.some(l=>l.logId===d.id))) early = reject("MANUAL_ASSOCIATION_REVIEW");
      if (!early && state!.appliedPoints !== saved!.points + state!.autoAdjustedPoints + state!.manualLinks.reduce((n,l)=>n+l.amount,0)) early = reject("APPLIED_POINTS_CONFLICT");
      const settlement = snapshot.reversalEvidence;
      const plan = early || (!settlement ? reject("REVERSAL_EVIDENCE_REVIEW") : planOrderPointReversal({
        policy:{insufficient:"hold_all",partialReturn:"verified_allocation",cancelPurchase:"confirmed_cancellation"},
        base:{identity:id,terms:state!.purchaseConditions,snapshot,
          ledger:{...id,purchasePoints:saved!.points,autoAdjustedPoints:state!.autoAdjustedPoints,manualLinks:state!.manualLinks,unlinkedManualAdjustment:false,lastUpdatedAt:state!.sourceUpdatedAt,lastFingerprint:state!.snapshotHash},
          manualReceipts:receipts,customer:{shop:customer.data()?.shop,points:customer.data()?.points},paused:settings.data()?.pointUpdatesPaused===true,decreasePolicy:"committed_edit_or_successful_refund"},
        settlement,redemptions:actual,redemptionInventoryComplete:useLogs.length===actual.length &&
          !logs.docs.some(d=>d.data().reason==="point_use" && !d.data().orderId) &&
          (!state?.reversal || (Array.isArray(state.reversal.redemptionLinks) && state.reversal.redemptionLinks.every(l=>actual.some(r=>r.redemptionId===l.redemptionId)))) }));
      if (plan.status==="stale") return plan;
      if (state && plan.fingerprint && state.sourceUpdatedAt===new Date(snapshot.updatedAt).toISOString() && state.snapshotHash && state.snapshotHash!==plan.fingerprint) {
        // Never overwrite an equal-time conflicting state. A zero-delta replay is safe.
        if (plan.purchaseDelta!==0 || plan.returnDelta!==0) { plan.status="hold";plan.code="SAME_TIME_DIFFERENT_SNAPSHOT";plan.purchaseDelta=0;plan.returnDelta=0; }
      }
      const targets = plan.returnTargets;
      const revision = state ? state.revision + 1 : 0;
      const history: { ref: FirebaseFirestore.DocumentReference; type: string; points: number; reason: string; discountCode?: string }[] = [];
      if (plan.status==="apply") {
        if (plan.purchaseDelta) history.push({ref:db.doc("point_logs/"+adjustmentHistoryId(id,revision,snapshot.updatedAt,plan.fingerprint!,state!.appliedPoints,plan.purchaseTargetPoints!)),type:plan.purchaseDelta>0?"add":"use",points:Math.abs(plan.purchaseDelta),reason:"order_adjustment"});
        for (const t of targets) if (t.returnedTarget>t.returnedBefore) history.push({ref:db.doc("point_logs/"+pointReturnHistoryId(id,t.redemptionId,revision,snapshot.updatedAt,plan.fingerprint!,t.returnedBefore,t.returnedTarget)),type:"add",points:t.returnedTarget-t.returnedBefore,reason:"point_return",discountCode:t.redemptionId});
        for (const h of history) if ((await tx.get(h.ref)).exists) throw Error("REVERSAL_RECEIPT_CONFLICT");
      }
      // All transaction reads are complete before the first write.
      if (plan.status==="hold" || plan.pendingReturnReason) {
        const old = pending.data();
        if (old?.shop && (old.shop!==id.shop || old.orderId!==id.orderId)) throw Error("PENDING_OWNERSHIP_CONFLICT");
        if (old?.customerId && old.customerId!==id.customerId) throw Error("PENDING_CUSTOMER_CONFLICT");
        const changes=Array.isArray(old?.replayPayload?.changes)?old.replayPayload.changes:[];
        if (!changes.some((c:unknown)=>hash(c)===hash(change))) changes.push(change);
        if (changes.length>128) throw Error("PENDING_CAPACITY_REACHED");
        tx.set(pendingRef,{shop:id.shop,orderId:id.orderId,customerId:id.customerId,type:"pending",points:0,reason:"pending_order_change",status:"pending",errorCode:plan.pendingReturnReason||plan.code,timestamp:old?.timestamp||new Date().toISOString(),replayPayload:{changes}},{merge:true});
        if (state && plan.code==="INSUFFICIENT_BALANCE") tx.update(purchaseRef,{"orderAdjustment.reversal":{version:1,purchaseTargetPoints:plan.purchaseTargetPoints??0,unrecoveredPoints:plan.unrecoveredPoints,returnedUsePoints:state.reversal?.returnedUsePoints??0,redemptionLinks:state.reversal?.redemptionLinks??[]}});
        if (plan.status==="hold") return plan;
      }
      const next:ReversalState={version:1,purchaseTargetPoints:plan.purchaseTargetPoints!,unrecoveredPoints:0,
        returnedUsePoints:targets.reduce((n,t)=>n+t.returnedTarget,0),redemptionLinks:actual.map(r=>({redemptionId:r.redemptionId,useLogId:r.useReceipt.id,usedPoints:r.usedPoints,returnedPoints:targets.find(t=>t.redemptionId===r.redemptionId)!.returnedTarget}))};
      if (plan.status==="apply") tx.update(customerRef,{points:plan.balanceAfter});
      if (state && (plan.status==="apply" || state.sourceUpdatedAt!==new Date(snapshot.updatedAt).toISOString() || state.snapshotHash!==plan.fingerprint))
        tx.update(purchaseRef,{"orderAdjustment.appliedPoints":plan.purchaseTargetPoints,"orderAdjustment.autoAdjustedPoints":state.autoAdjustedPoints+plan.purchaseDelta,"orderAdjustment.reversal":next,"orderAdjustment.sourceUpdatedAt":new Date(snapshot.updatedAt).toISOString(),"orderAdjustment.snapshotHash":plan.fingerprint,"orderAdjustment.revision":revision});
      for (const h of history) tx.create(h.ref,{shop:id.shop,orderId:id.orderId,customerId:id.customerId,customerDocId:id.customerDocId,type:h.type,points:h.points,reason:h.reason,reasonCode:h.reason,balanceAfter:plan.balanceAfter,timestamp:new Date().toISOString(),...(h.discountCode?{discountCode:h.discountCode}:{})});
      if (pending.exists && !plan.pendingReturnReason) tx.update(pendingRef,{status:"resolved",errorCode:null});
      return plan;
    }); } catch(error) { if (!(error instanceof Error) || error.message!=="REVERSAL_PREFLIGHT_CHANGED") throw error; }
  }
  await preserveOrderChange(db,id,change,"CUSTOMER_BUSY_RETRY");
  return {status:"hold",code:"CUSTOMER_BUSY_RETRY",purchaseDelta:0,returnDelta:0,returnTargets:[],unrecoveredPoints:0};
}
