import { applyOrderPointReversal } from "./orderPointReversalTransaction";
import { createHash } from "crypto";
import type { Firestore } from "firebase-admin/firestore";
import { verifiedOrderChangeTrigger, type OrderIdentity } from "./orderPointRecalculation";
import { applyOrderPointSnapshot, preserveOrderChange, pendingOrderChangeId } from "./orderPointAdjustment";
import { fetchOrderPointSnapshot, type QueryAPI } from "./orderPointSnapshot";

export function orderPointChangeHandler(db: Firestore, queryAPI: QueryAPI) {
  return async (req: Request) => {
    const raw = await req.text();
    let trigger: ReturnType<typeof verifiedOrderChangeTrigger>;
    try { trigger = verifiedOrderChangeTrigger(raw, req.headers, process.env.SHOPIFY_API_SECRET || ""); }
    catch { return Response.json({ success: false, error: "WEBHOOK_VERIFICATION_FAILED" }, { status: 401 }); }
    if (!raw || Buffer.byteLength(raw) > 1024 * 1024) return Response.json({ success: false, error: "PAYLOAD_LIMIT" }, { status: 413 });
    const purchase = await db.collection("point_logs").doc("purchase_" + trigger.orderId).get();
    const saved = purchase.data();
    const body = JSON.parse(raw);
    const customerId = String(saved?.customerId || body.customer?.id || "");
    const identity: OrderIdentity = { shop: trigger.shop, orderId: trigger.orderId, customerId,
      customerDocId: String(saved?.customerDocId || customerId) };
    const change = { topic: trigger.topic, updatedAt: typeof body.updated_at === "string" ? body.updated_at :
      typeof body.order_edit?.committed_at === "string" ? body.order_edit.committed_at :
      typeof body.processed_at === "string" ? body.processed_at : "", fingerprint: createHash("sha256").update(raw).digest("hex") };
    if (!/^[1-9][0-9]*$/.test(customerId)) {
      await preserveOrderChange(db, { ...identity, customerId: "", customerDocId: "" }, change, "PURCHASE_IDENTITY_UNAVAILABLE");
      return Response.json({ success: true, pending: true });
    }
    if (saved?.shop !== trigger.shop) {
      await preserveOrderChange(db, identity, change, "PURCHASE_IDENTITY_CONFLICT");
      return Response.json({ success: true, pending: true });
    }
    if (!saved?.orderAdjustment?.purchaseConditions) {
      await preserveOrderChange(db, identity, change, "PURCHASE_CONDITIONS_REVIEW");
      return Response.json({ success: true, pending: true });
    }
    let snapshot;
    try { snapshot = await fetchOrderPointSnapshot(queryAPI, identity, saved.orderAdjustment.purchaseConditions, trigger.topic, body.order_edit?.committed_at, true); }
    catch {
      await preserveOrderChange(db, identity, change, "SHOPIFY_SNAPSHOT_REVIEW");
      return Response.json({ success: true, pending: true });
    }
    // Querying Shopify/refresh occurs above, never inside the retryable transaction.
    const result = snapshot.cancelled || snapshot.fullyRefunded || snapshot.reversalEvidence?.discounts.length
      ? await applyOrderPointReversal(db, identity, snapshot, trigger.topic)
      : await applyOrderPointSnapshot(db, identity, snapshot, trigger.topic);
    return Response.json({ success: true, ...result });
  };
}

// Called by an authorized operator/recovery process. No claim of a new Shopify event.
export async function replayPendingOrderChange(db: Firestore, queryAPI: QueryAPI, identity: OrderIdentity) {
  const pending = await db.collection("point_logs").doc(pendingOrderChangeId(identity)).get();
  const saved = pending.data();
  if (!saved || saved.shop !== identity.shop || saved.orderId !== identity.orderId || saved.redactedAt)
    throw Error("PENDING_REPLAY_CONFLICT");
  const purchase = await db.collection("point_logs").doc("purchase_" + identity.orderId).get();
  const conditions = purchase.data()?.orderAdjustment?.purchaseConditions;
  if (!conditions) throw Error("PURCHASE_CONDITIONS_REVIEW");
  const changes: Array<{ topic: string; updatedAt: string }> = saved.replayPayload?.changes || [];
  const edit = [...changes].filter(c => c.topic === "orders/edited" && Number.isFinite(Date.parse(c.updatedAt)))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  const snapshot = await fetchOrderPointSnapshot(queryAPI, identity, conditions, edit ? "orders/edited" : "orders/updated", edit?.updatedAt, true);
  const topic = edit ? "orders/edited" : "orders/updated";
  return snapshot.cancelled || snapshot.fullyRefunded || snapshot.reversalEvidence?.discounts.length
    ? applyOrderPointReversal(db, identity, snapshot, topic) : applyOrderPointSnapshot(db, identity, snapshot, topic);
}
