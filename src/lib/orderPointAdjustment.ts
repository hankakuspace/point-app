import type { Firestore, Transaction as FirestoreTransaction } from "firebase-admin/firestore";
import { canonicalOrderHash, planOrderPointChange, type ManualLink, type ManualReceipt, type OrderIdentity,
  type OrderSnapshot, type PurchaseTerms, type Plan } from "./orderPointRecalculation";

export type OrderAdjustmentState = {
  version: number; purchaseConditions: PurchaseTerms; appliedPoints: number;
  autoAdjustedPoints: number; manualLinks: ManualLink[];
  sourceUpdatedAt: string | null; snapshotHash: string | null; revision: number;
};
type Change = { topic: string; updatedAt: string; fingerprint: string };
const digest = canonicalOrderHash;
const key = (x: OrderIdentity) => digest([x.shop, x.orderId]);
const validIdentity = (x: OrderIdentity) => {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(x.shop) || !/^[1-9][0-9]*$/.test(x.orderId) ||
      !/^[1-9][0-9]*$/.test(x.customerId) || !x.customerDocId || x.customerDocId.includes("/")) throw Error("INVALID_ORDER_IDENTITY");
};
export function adjustmentHistoryId(x: OrderIdentity, revision: number, updatedAt: string, fingerprint: string, before: number, target: number) {
  validIdentity(x);
  if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(before) || !Number.isSafeInteger(target) ||
      !Number.isFinite(Date.parse(updatedAt)) || !/^[a-f0-9]{64}$/.test(fingerprint)) throw Error("INVALID_ADJUSTMENT_STATE");
  return "order_adjustment_" + digest([x.shop, x.orderId, revision, new Date(updatedAt).toISOString(), fingerprint, before, target]);
}
export function pendingOrderChangeId(x: OrderIdentity) {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(x.shop) || !/^[1-9][0-9]*$/.test(x.orderId)) throw Error("INVALID_PENDING_IDENTITY");
  return "pending_order_change_" + key(x);
}

function queueChange(tx: FirestoreTransaction, ref: FirebaseFirestore.DocumentReference,
  previous: FirebaseFirestore.DocumentData | undefined, identity: OrderIdentity, change: Change, errorCode: string) {
  if (previous?.shop && (previous.shop !== identity.shop || previous.orderId !== identity.orderId)) throw Error("PENDING_OWNERSHIP_CONFLICT");
  if (previous?.redactedAt) throw Error("PENDING_REDACTED");
  if (previous?.customerId && identity.customerId && previous.customerId !== identity.customerId) throw Error("PENDING_CUSTOMER_CONFLICT");
  const changes: Change[] = Array.isArray(previous?.replayPayload?.changes) ? previous.replayPayload.changes : [];
  const next = changes.some(x => digest(x) === digest(change)) ? changes : [...changes, change];
  // Never silently discard old change evidence when the document reaches the safe bound.
  if (next.length > 128) throw Error("PENDING_CAPACITY_REACHED");
  tx.set(ref, { shop: identity.shop, orderId: identity.orderId, customerId: identity.customerId || null,
    type: "pending", points: 0, reason: "pending_order_change", status: "pending", errorCode,
    timestamp: previous?.timestamp || new Date().toISOString(), replayPayload: { changes: next } }, { merge: true });
}

export async function preserveOrderChange(db: Firestore, identity: OrderIdentity, change: Change, errorCode: string) {
  const ref = db.collection("point_logs").doc(pendingOrderChangeId(identity));
  await db.runTransaction(async tx => { const snap = await tx.get(ref); queueChange(tx, ref, snap.data(), identity, change, errorCode); });
}

// All network calls finish before this function. Transaction retry performs Firestore operations only.
export async function applyOrderPointSnapshot(db: Firestore, identity: OrderIdentity, snapshot: OrderSnapshot,
  topic: string): Promise<Plan> {
  validIdentity(identity);
  const purchaseRef = db.collection("point_logs").doc("purchase_" + identity.orderId);
  const customerRef = db.collection("customers").doc(identity.customerDocId);
  const pendingRef = db.collection("point_logs").doc(pendingOrderChangeId(identity));
  const sameVersion = (a: FirebaseFirestore.DocumentSnapshot, b: FirebaseFirestore.DocumentSnapshot) =>
    a.exists === b.exists && a.updateTime?.seconds === b.updateTime?.seconds && a.updateTime?.nanoseconds === b.updateTime?.nanoseconds;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Queries outside the locking transaction avoid collection/query lock inversion with CSV.
    // The customer version detects any intervening balance+history write, including new receipts.
    const beforeCustomer = await customerRef.get(), beforePurchase = await purchaseRef.get();
    const customerLogs = await db.collection("point_logs").where("customerId", "==", identity.customerDocId).get();
    const scope = beforePurchase.data()?.orderAdjustment?.manualLinks?.length
      ? await db.collection("point_logs").where("shop", "==", identity.shop).limit(501).get() : null;
    try { return await db.runTransaction(async tx => {
    // Match existing CSV/admin/point-use lock order: customer first.
    const customer = await tx.get(customerRef), purchase = await tx.get(purchaseRef);
    if (!sameVersion(customer, beforeCustomer) || !sameVersion(purchase, beforePurchase)) throw Error("PREFLIGHT_VERSION_CHANGED");
    const settings = await tx.get(db.collection("settings").doc("default")), pending = await tx.get(pendingRef);
    if (pending.data()?.redactedAt) throw Error("PENDING_REDACTED");
    const saved = purchase.data(), state = saved?.orderAdjustment as OrderAdjustmentState | undefined;
    const evidence = { ...snapshot, fetchedAt: null };
    const change = { topic, updatedAt: snapshot.updatedAt, fingerprint: digest(evidence) };
    const reject = (code: string): Plan => {
      queueChange(tx, pendingRef, pending.data(), identity, change, code);
      return { status: "hold", code, delta: 0, preserveChange: true };
    };
    if (!purchase.exists) return reject("PURCHASE_NOT_RECORDED");
    if (saved.shop !== identity.shop || saved.orderId !== identity.orderId ||
        String(saved.customerDocId || saved.customerId) !== identity.customerDocId ||
        (saved.customerDocId && String(saved.customerId) !== identity.customerId)) return reject("PURCHASE_IDENTITY_CONFLICT");
    if (!state || state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
        !Number.isSafeInteger(state.appliedPoints) || !Number.isSafeInteger(state.autoAdjustedPoints) ||
        !Array.isArray(state.manualLinks)) return reject("PURCHASE_CONDITIONS_REVIEW");
    const receipts: ManualReceipt[] = [];
    const unlinkedManual = customerLogs.docs.some(d => (d.data().reasonCode === "admin_edit" || d.data().reason === "admin_edit") &&
      !state.manualLinks.some(link => link.logId === d.id));
    if (unlinkedManual) return reject("MANUAL_ASSOCIATION_REVIEW");
    const pendingChanges: Change[] = pending.data()?.replayPayload?.changes || [];
    if (pendingChanges.some(c => Number.isFinite(Date.parse(c.updatedAt)) && Date.parse(c.updatedAt) > Date.parse(snapshot.updatedAt)))
      return reject("NEWER_PENDING_CHANGE");
    if (state.manualLinks.length) {
      // Existing collections only. Read every existing purchase in this shop before assigning any link.
      // Concurrent linkage to another existing order conflicts with this transaction's read set.
      if (!scope) throw Error("PREFLIGHT_VERSION_CHANGED");
      if (scope.size > 500) return reject("MANUAL_ASSOCIATION_SCOPE_REVIEW");
      for (const doc of scope.docs) {
        const current = await tx.get(doc.ref);
        if (!sameVersion(current, doc)) throw Error("PREFLIGHT_VERSION_CHANGED");
      }
      for (const link of state.manualLinks) {
        if (!link.logId || link.logId.includes("/")) return reject("MANUAL_ASSOCIATION_REVIEW");
        if (scope.docs.some(d => d.id !== purchase.id && d.data().orderAdjustment?.manualLinks?.some((v: ManualLink) => v.logId === link.logId)))
          return reject("MANUAL_LINK_USED_BY_ANOTHER_ORDER");
        const receipt = await tx.get(db.collection("point_logs").doc(link.logId));
        if (receipt.exists) receipts.push({ id: receipt.id, ...receipt.data() } as ManualReceipt);
      }
    }
    const plan = planOrderPointChange({ identity, terms: state.purchaseConditions, snapshot,
      ledger: { ...identity, purchasePoints: saved.points, autoAdjustedPoints: state.autoAdjustedPoints,
        manualLinks: state.manualLinks, unlinkedManualAdjustment: false,
        lastUpdatedAt: state.sourceUpdatedAt, lastFingerprint: state.snapshotHash },
      manualReceipts: receipts, customer: { shop: customer.data()?.shop, points: customer.data()?.points },
      paused: settings.data()?.pointUpdatesPaused === true, decreasePolicy: "committed_edit_or_successful_refund" });
    if (plan.status === "hold") return reject(plan.code);
    if (plan.status === "stale") return plan;
    if (plan.appliedPoints !== state.appliedPoints) return reject("APPLIED_POINTS_CONFLICT");
    if (plan.status === "noop") {
      // A paid addition may have changed the watermark without changing rounded points.
      if (state.sourceUpdatedAt !== new Date(snapshot.updatedAt).toISOString() || state.snapshotHash !== plan.fingerprint) {
        tx.update(purchaseRef, { "orderAdjustment.sourceUpdatedAt": new Date(snapshot.updatedAt).toISOString(),
          "orderAdjustment.snapshotHash": plan.fingerprint, "orderAdjustment.revision": state.revision + 1 });
      }
      if (pending.exists) tx.update(pendingRef, { status: "resolved", errorCode: null });
      return plan;
    }
    const revision = state.revision + 1;
    const logRef = db.collection("point_logs").doc(adjustmentHistoryId(identity, revision, snapshot.updatedAt,
      plan.fingerprint!, state.appliedPoints, plan.targetPoints!));
    const previous = await tx.get(logRef);
    if (previous.exists) return reject("ADJUSTMENT_RECEIPT_CONFLICT");
    tx.update(customerRef, { points: plan.balanceAfter });
    tx.update(purchaseRef, { "orderAdjustment.appliedPoints": plan.targetPoints,
      "orderAdjustment.autoAdjustedPoints": state.autoAdjustedPoints + plan.delta,
      "orderAdjustment.sourceUpdatedAt": new Date(snapshot.updatedAt).toISOString(), "orderAdjustment.snapshotHash": plan.fingerprint,
      "orderAdjustment.revision": revision });
    tx.create(logRef, { shop: identity.shop, orderId: identity.orderId, customerId: identity.customerId,
      customerDocId: identity.customerDocId, type: plan.delta > 0 ? "add" : "use", points: Math.abs(plan.delta),
      reason: "order_adjustment", reasonCode: "order_adjustment", balanceAfter: plan.balanceAfter,
      timestamp: new Date().toISOString() });
    if (pending.exists) tx.update(pendingRef, { status: "resolved", errorCode: null });
    return plan;
    }); } catch (error) {
      if (!(error instanceof Error) || error.message !== "PREFLIGHT_VERSION_CHANGED") throw error;
    }
  }
  await preserveOrderChange(db, identity, { topic, updatedAt: snapshot.updatedAt,
    fingerprint: digest({ ...snapshot, fetchedAt: null }) }, "CUSTOMER_BUSY_RETRY");
  return { status: "hold", code: "CUSTOMER_BUSY_RETRY", delta: 0, preserveChange: true };
}
