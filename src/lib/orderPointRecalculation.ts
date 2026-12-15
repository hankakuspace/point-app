import { createHash, createHmac, timingSafeEqual } from "crypto";

// Calculation-only domain contract. No Firebase, token access, API calls or writes.
// Not wired to production routes until persistence and business policies are approved.
export type OrderIdentity = { shop: string; orderId: string; customerId: string; customerDocId: string };
export type PurchaseTerms = {
  verified: boolean; evidenceIds: string[]; rate: number; currency: string;
  originalBase: number; originalPoints: number; includeShipping: boolean;
  basis: "legacy_total" | "legacy_subtotal" | "legacy_eligible_lines";
  rounding: "legacy_floor";
  excludedTags?: string[]; calculatorVersion?: string; apiVersion?: string;
  taxPolicy?: string; pointDiscountPolicy?: string;
  lines?: RemainingLine[];
};
export type RemainingLine = {
  id: string; productId: string | null; kind: "product" | "custom" | "unknown";
  eligible: boolean; eligibilityVerified: boolean; productLookupFailed: boolean;
  // Already net of removals, refunds and all relevant discounts. Never quantity * original price.
  remainingNet: number;
};
export type Transaction = { id: string; kind: string; status: string; amount: number; parentId?: string };
export type ReversalSnapshotEvidence = {
  complete: boolean; verified: boolean; cancelledAt: string | null;
  successfulCapturedAmount: number; successfulRefundedAmount: number;
  pendingRefund: boolean; voidConfirmed: boolean; neverCapturedConfirmed: boolean;
  discounts: { redemptionId: string; originalDiscountAmount: number; refundedDiscountAmount: number; allocationVerified: boolean }[];
};
export type OrderSnapshot = OrderIdentity & {
  reversalEvidence?: ReversalSnapshotEvidence;
  updatedAt: string; fetchedAt: string; complete: boolean; currency: string;
  currentTotal: number; currentSubtotal: number; pointDiscountDeduction: number;
  lines: RemainingLine[]; transactions: Transaction[]; outstanding: number;
  committedEdit: boolean; refundChange: boolean; cancelled: boolean; fullyRefunded: boolean;
  // An adapter must prove how the current amounts/discounts map to the purchased calculator.
  monetaryBasisVerified: boolean;
};
export type ManualLink = {
  orderId: string; operationId: string; logId: string; amount: number;
  association: "approved_ledger";
};
export type ManualReceipt = {
  id: string; shop: string; customerId: string; reasonCode: string;
  type: string; points: number; balanceAfter: number;
};
export type OrderLedger = OrderIdentity & {
  purchasePoints: number; autoAdjustedPoints: number;
  manualLinks: ManualLink[]; unlinkedManualAdjustment: boolean;
  lastUpdatedAt: string | null; lastFingerprint: string | null;
};
export type PlanInput = {
  identity: OrderIdentity; terms: PurchaseTerms | null; snapshot: OrderSnapshot;
  ledger: OrderLedger; manualReceipts: ManualReceipt[];
  customer: { shop?: string; points: number }; paused: boolean;
  // Explicit policy selection for isolated testing; production activation requires approval.
  decreasePolicy: "committed_edit_or_successful_refund";
};
export type Plan = {
  status: "apply" | "noop" | "hold" | "stale"; code: string;
  delta: number; targetPoints?: number; appliedPoints?: number; balanceAfter?: number;
  fingerprint?: string; preserveChange: boolean;
};
export function canonicalOrderHash(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, item]) => [k, normalize(item)]));
    return v;
  };
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}
const hash = canonicalOrderHash;
const canonicalShop = (v: string) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(v);
const safeMoney = (v: number) => Number.isSafeInteger(v) && v >= 0;
const time = (v: string) => typeof v === "string" && /^\d{4}-\d\d-\d\dT.*Z$/.test(v) && Number.isFinite(Date.parse(v));
const same = (a: OrderIdentity, b: OrderIdentity) =>
  a.shop === b.shop && a.orderId === b.orderId && a.customerId === b.customerId && a.customerDocId === b.customerDocId;
const hold = (code: string): Plan => ({ status: "hold", code, delta: 0, preserveChange: true });

export function planOrderPointChange(input: PlanInput): Plan {
  const { identity, terms, snapshot: s, ledger: l } = input;
  if (!canonicalShop(identity.shop) || !/^[1-9][0-9]*$/.test(identity.orderId) ||
      !/^[1-9][0-9]*$/.test(identity.customerId) || !identity.customerDocId ||
      !same(identity, s) || !same(identity, l)) return hold("ORDER_IDENTITY_CONFLICT");
  if (input.customer.shop !== identity.shop) return hold("CUSTOMER_OWNERSHIP_REVIEW");
  if (!safeMoney(input.customer.points)) return hold("CUSTOMER_BALANCE_INVALID");
  if (!terms?.verified || !Array.isArray(terms.evidenceIds) || !terms.evidenceIds.length || terms.rounding !== "legacy_floor" ||
      !Number.isFinite(terms.rate) || terms.rate < 0 || !safeMoney(terms.originalBase) ||
      !safeMoney(terms.originalPoints) || terms.originalPoints !== l.purchasePoints ||
      Math.floor(terms.originalBase * terms.rate) !== terms.originalPoints) return hold("PURCHASE_CONDITIONS_REVIEW");
  if (s.currency !== "JPY" || terms.currency !== s.currency) return hold("CURRENCY_REVIEW");
  if (!s.complete || !s.monetaryBasisVerified) return hold("INCOMPLETE_ORDER_BASIS");
  if (!time(s.updatedAt) || !time(s.fetchedAt) || Date.parse(s.updatedAt) > Date.parse(s.fetchedAt) ||
      (l.lastUpdatedAt !== null && !time(l.lastUpdatedAt))) return hold("SNAPSHOT_TIME_INVALID");
  if (s.cancelled || s.fullyRefunded) return hold("PHASE6_REQUIRED");
  if (![s.currentTotal, s.currentSubtotal, s.pointDiscountDeduction].every(safeMoney) ||
      !Number.isSafeInteger(s.outstanding) || s.currentSubtotal > s.currentTotal ||
      !Number.isSafeInteger(l.autoAdjustedPoints)) return hold("AMOUNT_INVALID");
  if (s.lines.some(x => !x.id || !safeMoney(x.remainingNet) || !x.eligibilityVerified || x.productLookupFailed ||
      (x.kind === "unknown" && terms.basis === "legacy_eligible_lines") || (x.kind === "product" && !x.productId) || (x.kind === "custom" && x.productId !== null)) ||
      new Set(s.lines.map(x => x.id)).size !== s.lines.length) return hold("LINE_BASIS_REVIEW");
  if (new Set(s.transactions.map(x => x.id)).size !== s.transactions.length ||
      s.transactions.some(x => !x.id || !safeMoney(x.amount) ||
        !["SALE", "CAPTURE", "AUTHORIZATION", "REFUND", "VOID"].includes(x.kind) ||
        !["SUCCESS", "PENDING", "FAILURE", "ERROR", "AWAITING_RESPONSE", "UNKNOWN"].includes(x.status))) return hold("TRANSACTION_REVIEW");
  if (l.unlinkedManualAdjustment) return hold("MANUAL_ASSOCIATION_REVIEW");
  if (new Set(l.manualLinks.map(x => x.logId)).size !== l.manualLinks.length ||
      new Set(l.manualLinks.map(x => x.operationId)).size !== l.manualLinks.length) return hold("MANUAL_ASSOCIATION_REVIEW");
  let manual = 0;
  for (const link of l.manualLinks) {
    const receipts = input.manualReceipts.filter(x => x.id === link.logId);
    const expectedId = "admin_adjustment_" + hash([identity.shop, link.operationId.toLowerCase()]);
    if (link.association !== "approved_ledger" || link.orderId !== identity.orderId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(link.operationId) ||
        link.logId !== expectedId || !Number.isSafeInteger(link.amount) || receipts.length !== 1) return hold("MANUAL_ASSOCIATION_REVIEW");
    const receipt = receipts[0];
    if (receipt.shop !== identity.shop || receipt.customerId !== identity.customerDocId ||
        receipt.reasonCode !== "admin_edit" || !safeMoney(receipt.points) || !Number.isSafeInteger(receipt.balanceAfter) ||
        (receipt.type !== "add" && receipt.type !== "use") ||
        (receipt.type === "add" ? receipt.points : -receipt.points) !== link.amount) return hold("MANUAL_RECEIPT_CONFLICT");
    manual += link.amount;
  }
  const applied = l.purchasePoints + l.autoAdjustedPoints + manual;
  if (!safeMoney(applied)) return hold("ORDER_LEDGER_INVALID");
  const eligible = s.lines.filter(x => x.eligible).reduce((n, x) => n + x.remainingNet, 0);
  if (!safeMoney(eligible) || eligible > s.currentSubtotal) return hold("LINE_AMOUNT_CONFLICT");
  let base: number;
  switch (terms.basis) {
    case "legacy_total": base = s.currentTotal; break;
    case "legacy_subtotal": base = s.currentSubtotal > 0 ? s.currentSubtotal : s.currentTotal; break;
    case "legacy_eligible_lines":
      base = eligible + (terms.includeShipping && eligible > 0 ? s.currentTotal - s.currentSubtotal : 0); break;
    default: return hold("PURCHASE_CONDITIONS_REVIEW");
  }
  if (!safeMoney(base)) return hold("AMOUNT_INVALID");
  const target = Math.floor(Math.max(base - s.pointDiscountDeduction, 0) * terms.rate);
  if (!safeMoney(target)) return hold("POINTS_OVERFLOW");
  const fingerprint = hash([identity.shop, identity.orderId, identity.customerId, terms,
    s.currentTotal, s.currentSubtotal, s.pointDiscountDeduction, s.outstanding,
    [...s.lines].sort((a, b) => a.id.localeCompare(b.id)),
    [...s.transactions].sort((a, b) => a.id.localeCompare(b.id)), s.committedEdit, s.refundChange]);
  if (l.lastUpdatedAt && Date.parse(s.updatedAt) < Date.parse(l.lastUpdatedAt))
    return { status: "stale", code: "OLDER_SNAPSHOT", delta: 0, preserveChange: false };
  if (l.lastUpdatedAt && Date.parse(l.lastUpdatedAt) === Date.parse(s.updatedAt) && l.lastFingerprint && l.lastFingerprint !== fingerprint)
    return hold("SAME_TIME_DIFFERENT_SNAPSHOT");
  const delta = target - applied;
  if (input.paused) return hold("POINT_UPDATES_PAUSED");
  if (delta < 0) {
    if (input.decreasePolicy !== "committed_edit_or_successful_refund") return hold("POLICY_REVIEW");
    if (!s.committedEdit && (!s.refundChange || !s.transactions.some(x => x.kind === "REFUND" && x.status === "SUCCESS")))
      return hold("REFUND_NOT_SETTLED");
    if (!s.committedEdit && s.transactions.some(x => x.kind === "REFUND" && x.status !== "SUCCESS"))
      return hold("MIXED_REFUND_STATES_REVIEW");
  }
  const netPaid = s.transactions.reduce((n, x) => x.status !== "SUCCESS" ? n :
    n + (x.kind === "SALE" || x.kind === "CAPTURE" ? x.amount : x.kind === "REFUND" ? -x.amount : 0), 0);
  if (delta > 0 && (s.outstanding > 0 || netPaid < s.currentTotal ||
      s.transactions.some(x => ["SALE", "CAPTURE"].includes(x.kind) && ["PENDING", "AWAITING_RESPONSE", "UNKNOWN"].includes(x.status))))
    return hold("ADDITIONAL_PAYMENT_NOT_SETTLED");
  if (!Number.isSafeInteger(input.customer.points + delta)) return hold("POINTS_OVERFLOW");
  if (input.customer.points + delta < 0) return hold("INSUFFICIENT_BALANCE");
  return { status: delta === 0 ? "noop" : "apply", code: delta === 0 ? "ALREADY_RECONCILED" : "CUMULATIVE_DIFFERENCE",
    delta, targetPoints: target, appliedPoints: applied, balanceAfter: input.customer.points + delta,
    fingerprint, preserveChange: false };
}

// Authenticated event is only a trigger. Never award points from the event's delta or stale amount.
export function verifiedOrderChangeTrigger(raw: string, headers: Headers, secret: string) {
  if (!secret) throw new Error("WEBHOOK_SECRET_REQUIRED");
  const header = headers.get("x-shopify-hmac-sha256") || "";
  const expected = createHmac("sha256", secret).update(raw, "utf8").digest("base64");
  if (header.length !== expected.length || !timingSafeEqual(Buffer.from(header), Buffer.from(expected))) throw new Error("WEBHOOK_SIGNATURE_INVALID");
  const shop = headers.get("x-shopify-shop-domain") || "";
  const topic = headers.get("x-shopify-topic") || "";
  if (!canonicalShop(shop) || !["orders/paid", "orders/edited", "orders/updated", "refunds/create", "orders/cancelled"].includes(topic)) throw new Error("WEBHOOK_CONTEXT_INVALID");
  const body = JSON.parse(raw);
  const id = topic === "orders/edited" ? body.order_edit?.order_id : topic === "refunds/create" ? body.order_id : body.id;
  if (typeof id !== "string" && !Number.isSafeInteger(id)) throw new Error("ORDER_ID_UNSAFE");
  const orderId = String(id);
  if (!/^[1-9][0-9]*$/.test(orderId)) throw new Error("ORDER_ID_INVALID");
  return { shop, topic, orderId };
}
