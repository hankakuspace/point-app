import { canonicalOrderHash, planOrderPointChange, type PlanInput } from "./orderPointRecalculation";

// Side-effect-free policy kernel. No route imports this module and no new stored
// fields are written until the business and persistence policies are approved.
export type ReversalPolicy = {
  insufficient: "hold_all";
  partialReturn: "verified_allocation" | "manual_review";
  cancelPurchase: "confirmed_cancellation" | "settled_refund";
};
export type RedemptionEvidence = {
  redemptionId: string; shop: string; orderId: string; customerDocId: string;
  status: "used" | "issued" | "expired";
  usedPoints: number; returnedPoints: number; returnReceiptsVerified: boolean;
  useReceipt: { id: string; shop: string; orderId: string; customerId: string;
    customerDocId?: string; type: string; reason: string; points: number };
  // Allocation to this exact point discount, NOT total order refund / total order.
  originalDiscountAmount: number; refundedDiscountAmount: number;
  allocationVerified: boolean;
};
export type ReversalInput = {
  base: PlanInput; policy: ReversalPolicy | null;
  settlement: { complete: boolean; verified: boolean; cancelledAt: string | null;
    successfulCapturedAmount: number; successfulRefundedAmount: number;
    pendingRefund: boolean; voidConfirmed: boolean; neverCapturedConfirmed: boolean };
  redemptions: RedemptionEvidence[]; redemptionInventoryComplete: boolean;
};
export type ReversalPlan = {
  status: "apply" | "noop" | "hold" | "stale"; code: string;
  purchaseDelta: number; returnDelta: number; purchaseTargetPoints?: number;
  pendingReturnReason?: string;
  returnTargets: { redemptionId: string; returnedBefore: number; returnedTarget: number }[];
  unrecoveredPoints: number; balanceAfter?: number; fingerprint?: string;
};
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validTime = (s: string) => typeof s === "string" && /^\d{4}-\d\d-\d\dT.*Z$/.test(s) && Number.isFinite(Date.parse(s));
const hold = (code: string, unrecoveredPoints = 0): ReversalPlan => ({ status: "hold", code,
  purchaseDelta: 0, returnDelta: 0, returnTargets: [], unrecoveredPoints });
const matches = (a: PlanInput["identity"], b: PlanInput["identity"]) =>
  a.shop === b.shop && a.orderId === b.orderId && a.customerId === b.customerId && a.customerDocId === b.customerDocId;

export function planOrderPointReversal(input: ReversalInput): ReversalPlan {
  const { base: b, settlement: s, policy } = input, id = b.identity, order = b.snapshot;
  if (!policy || policy.insufficient !== "hold_all" ||
      !["verified_allocation", "manual_review"].includes(policy.partialReturn) ||
      !["confirmed_cancellation", "settled_refund"].includes(policy.cancelPurchase)) return hold("REVERSAL_POLICY_REVIEW");
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(id.shop) || !/^[1-9][0-9]*$/.test(id.orderId) ||
      !/^[1-9][0-9]*$/.test(id.customerId) || !id.customerDocId || id.customerDocId.includes("/") ||
      !matches(id, order) || !matches(id, b.ledger)) return hold("ORDER_IDENTITY_CONFLICT");
  if (b.customer.shop !== id.shop) return hold("CUSTOMER_OWNERSHIP_REVIEW");
  if (!natural(b.customer.points)) return hold("CUSTOMER_BALANCE_INVALID");
  if (b.paused) return hold("POINT_UPDATES_PAUSED");
  if (!order.complete || !s.complete || !s.verified || !input.redemptionInventoryComplete) return hold("REVERSAL_EVIDENCE_REVIEW");
  if (!validTime(order.updatedAt) || !validTime(order.fetchedAt) || Date.parse(order.updatedAt) > Date.parse(order.fetchedAt))
    return hold("SNAPSHOT_TIME_INVALID");
  if (b.ledger.lastUpdatedAt) {
    if (!validTime(b.ledger.lastUpdatedAt)) return hold("SNAPSHOT_TIME_INVALID");
    if (Date.parse(order.updatedAt) < Date.parse(b.ledger.lastUpdatedAt))
      return { ...hold("OLDER_SNAPSHOT"), status: "stale" };
  }
  const terms = b.terms;
  if (!terms?.verified || !terms.evidenceIds?.length || terms.rounding !== "legacy_floor" ||
      !Number.isFinite(terms.rate) || terms.rate < 0 || !natural(terms.originalBase) || !natural(terms.originalPoints) ||
      terms.originalPoints !== b.ledger.purchasePoints || Math.floor(terms.originalBase * terms.rate) !== terms.originalPoints)
    return hold("PURCHASE_CONDITIONS_REVIEW");
  if (terms.currency !== "JPY" || order.currency !== "JPY") return hold("CURRENCY_REVIEW");
  if (!Number.isSafeInteger(b.ledger.autoAdjustedPoints) || b.ledger.unlinkedManualAdjustment ||
      new Set(b.ledger.manualLinks.map(x => x.logId)).size !== b.ledger.manualLinks.length ||
      new Set(b.ledger.manualLinks.map(x => x.operationId)).size !== b.ledger.manualLinks.length)
    return hold("MANUAL_ASSOCIATION_REVIEW");
  let manual = 0;
  for (const link of b.ledger.manualLinks) {
    const receipts = b.manualReceipts.filter(r => r.id === link.logId), r = receipts[0];
    if (link.association !== "approved_ledger" || link.orderId !== id.orderId ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(link.operationId) ||
        link.logId !== "admin_adjustment_" + canonicalOrderHash([id.shop, link.operationId.toLowerCase()]) ||
        !Number.isSafeInteger(link.amount) || receipts.length !== 1 || r.shop !== id.shop ||
        r.customerId !== id.customerDocId || r.reasonCode !== "admin_edit" || !natural(r.points) ||
        !Number.isSafeInteger(r.balanceAfter) || !["add", "use"].includes(r.type) ||
        (r.type === "add" ? r.points : -r.points) !== link.amount) return hold("MANUAL_RECEIPT_CONFLICT");
    manual += link.amount;
  }
  const applied = b.ledger.purchasePoints + b.ledger.autoAdjustedPoints + manual;
  if (!natural(applied)) return hold("ORDER_LEDGER_INVALID");
  if (![s.successfulCapturedAmount, s.successfulRefundedAmount].every(natural) ||
      s.successfulRefundedAmount > s.successfulCapturedAmount) return hold("SETTLEMENT_AMOUNT_REVIEW");
  if (new Set(order.transactions.map(t => t.id)).size !== order.transactions.length ||
      order.transactions.some(t => !t.id || !natural(t.amount) ||
        !["SALE", "CAPTURE", "AUTHORIZATION", "REFUND", "VOID"].includes(t.kind) ||
        !["SUCCESS", "PENDING", "FAILURE", "ERROR", "AWAITING_RESPONSE", "UNKNOWN"].includes(t.status)))
    return hold("TRANSACTION_REVIEW");
  const captured = order.transactions.reduce((n, t) => n +
    (["SALE", "CAPTURE"].includes(t.kind) && t.status === "SUCCESS" ? t.amount : 0), 0);
  const refunded = order.transactions.reduce((n, t) => n + (t.kind === "REFUND" && t.status === "SUCCESS" ? t.amount : 0), 0);
  if (!natural(captured) || !natural(refunded) || captured !== s.successfulCapturedAmount || refunded !== s.successfulRefundedAmount ||
      s.pendingRefund !== order.transactions.some(t => t.kind === "REFUND" && ["PENDING", "AWAITING_RESPONSE", "UNKNOWN"].includes(t.status)))
    return hold("SETTLEMENT_AMOUNT_REVIEW");
  if (s.voidConfirmed && (!order.transactions.some(t => t.kind === "VOID" && t.status === "SUCCESS") ||
      order.transactions.some(t=>["SALE","CAPTURE","AUTHORIZATION"].includes(t.kind) && ["PENDING","AWAITING_RESPONSE","UNKNOWN"].includes(t.status)) ||
      order.transactions.filter(t=>t.kind==="AUTHORIZATION" && t.status==="SUCCESS").some(a=>!order.transactions.some(v=>v.kind==="VOID" && v.status==="SUCCESS" && v.parentId===a.id && v.amount===a.amount)))) return hold("VOID_EVIDENCE_REVIEW");
  if (s.neverCapturedConfirmed && (captured !== 0 || order.transactions.some(t=>["SALE","CAPTURE","AUTHORIZATION"].includes(t.kind) && ["SUCCESS","PENDING","AWAITING_RESPONSE","UNKNOWN"].includes(t.status)))) return hold("SETTLEMENT_AMOUNT_REVIEW");
  if (order.cancelled !== !!s.cancelledAt || (s.cancelledAt && (!validTime(s.cancelledAt) || Date.parse(s.cancelledAt) > Date.parse(order.updatedAt))))
    return hold("CANCELLATION_EVIDENCE_REVIEW");
  const refundSettled = captured > 0 && refunded === captured && !s.pendingRefund;
  const noPayment = captured === 0 && (s.neverCapturedConfirmed || s.voidConfirmed);
  if (order.fullyRefunded && !refundSettled && !(order.cancelled && noPayment)) return hold("REFUND_NOT_SETTLED");
  let purchaseDelta: number, purchaseTargetPoints: number;
  if (order.cancelled || order.fullyRefunded) {
    if (order.cancelled && policy.cancelPurchase === "settled_refund" && !refundSettled && !noPayment) return hold("REFUND_NOT_SETTLED");
    purchaseTargetPoints = 0; purchaseDelta = applied === 0 ? 0 : -applied;
  } else {
    // The combined purchase+return fingerprint is checked by this transaction;
    // do not compare it to the purchase-only calculator fingerprint. Time ordering remains enforced.
    const purchase = planOrderPointChange({ ...b, ledger: { ...b.ledger, lastFingerprint: null } });
    if (purchase.status === "hold" || purchase.status === "stale") return { ...hold(purchase.code), status: purchase.status };
    purchaseDelta = purchase.delta; purchaseTargetPoints = purchase.targetPoints!;
  }
  if (new Set(input.redemptions.map(r => r.redemptionId)).size !== input.redemptions.length ||
      new Set(input.redemptions.map(r => r.useReceipt.id)).size !== input.redemptions.length) return hold("REDEMPTION_LINK_CONFLICT");
  const returnTargets: ReversalPlan["returnTargets"] = [];
  let returnDelta = 0;
  for (const r of input.redemptions) {
    const receipt = r.useReceipt;
    if (!r.redemptionId || r.redemptionId.includes("/") || r.shop !== id.shop || r.orderId !== id.orderId ||
        r.customerDocId !== id.customerDocId || r.status !== "used" || receipt.shop !== id.shop ||
        receipt.orderId !== id.orderId || receipt.customerId !== id.customerDocId ||
        (receipt.customerDocId !== undefined && receipt.customerDocId !== id.customerDocId) ||
        receipt.id !== `point_use_${id.orderId}_${r.redemptionId}` || receipt.reason !== "point_use" || receipt.type !== "use" ||
        !natural(r.usedPoints) || r.usedPoints === 0 || receipt.points !== r.usedPoints || !r.returnReceiptsVerified ||
        !natural(r.returnedPoints) || r.returnedPoints > r.usedPoints) return hold("REDEMPTION_LINK_CONFLICT");
    let target = r.returnedPoints;
    if (order.cancelled || order.fullyRefunded) {
      // Cancellation alone does not prove money or the consumed discount was returned.
      if (refundSettled || noPayment) target = r.usedPoints;
    } else if (order.refundChange) {
      if (policy.partialReturn === "manual_review" || !r.allocationVerified || s.pendingRefund ||
          order.transactions.some(t => t.kind === "REFUND" && t.status !== "SUCCESS") ||
          !natural(r.originalDiscountAmount) || r.originalDiscountAmount === 0 ||
          !natural(r.refundedDiscountAmount) || r.refundedDiscountAmount > r.originalDiscountAmount)
        return hold("POINT_RETURN_ALLOCATION_REVIEW");
      // Integer cumulative allocation avoids per-refund rounding and floating overflow.
      target = Number(BigInt(r.usedPoints) * BigInt(r.refundedDiscountAmount) / BigInt(r.originalDiscountAmount));
    }
    if (target < r.returnedPoints) return hold("RETURNED_POINTS_REGRESSION_REVIEW");
    returnDelta += target - r.returnedPoints;
    returnTargets.push({ redemptionId: r.redemptionId, returnedBefore: r.returnedPoints, returnedTarget: target });
  }
  if (!natural(returnDelta)) return hold("POINTS_OVERFLOW");
  // Proposed hold-all policy does not offset an insufficient purchase clawback
  // with a simultaneously proposed return. No implicit future-debt collection.
  const unrecovered = Math.max(0, -purchaseDelta - b.customer.points);
  if (unrecovered > 0) return { ...hold("INSUFFICIENT_BALANCE", unrecovered), purchaseTargetPoints };
  const balanceAfter = b.customer.points + purchaseDelta + returnDelta;
  if (!natural(balanceAfter)) return hold("POINTS_OVERFLOW");
  const fingerprint = canonicalOrderHash([id, order.updatedAt, purchaseTargetPoints, s,
    returnTargets.map(r => ({ redemptionId: r.redemptionId, returnedTarget: r.returnedTarget })).sort((a, z) => a.redemptionId.localeCompare(z.redemptionId))]);
  return { status: purchaseDelta === 0 && returnDelta === 0 ? "noop" : "apply", code: "REVERSAL_CUMULATIVE_DIFFERENCE",
    purchaseDelta, returnDelta, purchaseTargetPoints, returnTargets, unrecoveredPoints: 0, balanceAfter, fingerprint,
    ...(order.cancelled && input.redemptions.length > 0 && !refundSettled && !noPayment ? { pendingReturnReason: "REFUND_NOT_SETTLED" } : {}) };
}
