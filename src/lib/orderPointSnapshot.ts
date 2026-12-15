import type { OrderIdentity, OrderSnapshot, PurchaseTerms, RemainingLine, Transaction, ReversalSnapshotEvidence } from "./orderPointRecalculation";
export type QueryAPI = (query: string, variables: Record<string, unknown>, shop: string) => Promise<Record<string, unknown>>;
type Money = { shopMoney: { amount: string; currencyCode: string } };
type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean } };
type ApiTransaction = { id: string; kind: string; status: string; amountSet: Money; parentTransaction?: { id: string } | null };
type ApiLine = { id: string; quantity: number; currentQuantity: number; originalUnitPriceSet: Money;
  product: { legacyResourceId: string } | null;
  discountAllocations?: { allocatedAmountSet: Money; discountApplication: { index: number } }[] };
type ApiRefund = { id: string; refundLineItems: Connection<{ quantity: number; lineItem: { id: string }; subtotalSet: Money }>;
  transactions: Connection<ApiTransaction> };
type ApiOrder = { legacyResourceId: string; updatedAt: string; currencyCode: string; edited: boolean;
  cancelledAt: string | null; displayFinancialStatus: string; customer: { legacyResourceId: string } | null;
  currentTotalPriceSet: Money; currentSubtotalPriceSet: Money; totalOutstandingSet: Money;
  totalPriceSet?: Money; subtotalPriceSet?: Money;
  discountApplications?: Connection<{ index: number; code?: string }>;
  lineItems: Connection<ApiLine>; transactions: ApiTransaction[]; refunds: ApiRefund[] };
const amount = (v: unknown) => {
  if (typeof v !== "string" || !/^-?[0-9]+(?:\.0+)?$/.test(v) || !Number.isSafeInteger(Number(v))) throw Error("UNVERIFIED_JPY_AMOUNT");
  return Number(v);
};
// Match REST purchase evidence to GraphQL line IDs without changing stored evidence.
// Only the LineItem resource is canonicalized; other GID types never alias a line.
const canonicalLineIdentity = (id: string) => {
  if (typeof id !== "string" || !id) throw Error("LINE_IDENTITY_INVALID");
  return id.replace(/^gid:\/\/shopify\/LineItem\/([1-9][0-9]*)$/, "$1");
};
const QUERY = `query OrderPointChange($id:ID!){order(id:$id){legacyResourceId updatedAt currencyCode edited cancelledAt displayFinancialStatus
 currentTotalPriceSet{shopMoney{amount currencyCode}} currentSubtotalPriceSet{shopMoney{amount currencyCode}}
 totalOutstandingSet{shopMoney{amount currencyCode}} customer{legacyResourceId}
 lineItems(first:250){nodes{id quantity currentQuantity originalUnitPriceSet{shopMoney{amount}} product{legacyResourceId}} pageInfo{hasNextPage}}
 transactions(first:250){id kind status amountSet{shopMoney{amount currencyCode}}}
 refunds{id refundLineItems(first:250){nodes{quantity lineItem{id} subtotalSet{shopMoney{amount currencyCode}}} pageInfo{hasNextPage}}
 transactions(first:250){nodes{id kind status amountSet{shopMoney{amount currencyCode}}} pageInfo{hasNextPage}}}}}`;
// Uses the caller's existing API/version/auth/refresh path; no token handling or version change.
export async function fetchOrderPointSnapshot(queryAPI: QueryAPI, identity: OrderIdentity, terms: PurchaseTerms,
  topic: string, committedAt?: string, includeReversal = false): Promise<OrderSnapshot> {
  const query = includeReversal ? QUERY.replace("legacyResourceId updatedAt", "totalPriceSet{shopMoney{amount currencyCode}} subtotalPriceSet{shopMoney{amount currencyCode}} discountApplications(first:250){nodes{index ... on DiscountCodeApplication{code}} pageInfo{hasNextPage}} legacyResourceId updatedAt").replace("nodes{id quantity currentQuantity", "nodes{id discountAllocations{allocatedAmountSet{shopMoney{amount currencyCode}} discountApplication{index}} quantity currentQuantity").replace("transactions(first:250){id kind status", "transactions(first:250){id parentTransaction{id} kind status") : QUERY;
  const data = await queryAPI(query, { id: "gid://shopify/Order/" + identity.orderId }, identity.shop);
  const order = data.order as ApiOrder | undefined;
  if (!order || String(order.legacyResourceId) !== identity.orderId || String(order.customer?.legacyResourceId) !== identity.customerId)
    throw Error("SHOPIFY_ORDER_IDENTITY_CONFLICT");
  if (order.currencyCode !== "JPY" || [order.currentTotalPriceSet, order.currentSubtotalPriceSet, order.totalOutstandingSet]
      .some(m => m?.shopMoney?.currencyCode !== "JPY")) throw Error("CURRENCY_REVIEW");
  if (!order.lineItems?.nodes || order.lineItems.pageInfo?.hasNextPage || !Array.isArray(order.transactions) ||
      order.transactions.length >= 250 || !Array.isArray(order.refunds) || order.refunds.some((r: ApiRefund) =>
        !r.refundLineItems?.nodes || r.refundLineItems.pageInfo?.hasNextPage || r.transactions?.pageInfo?.hasNextPage || !r.transactions?.nodes))
    throw Error("INCOMPLETE_ORDER_PAGINATION");
  const nodes = order.lineItems.nodes;
  const lines: RemainingLine[] = nodes.map((line: ApiLine) => {
    if (!Number.isSafeInteger(line.currentQuantity) || line.currentQuantity < 0) throw Error("LINE_QUANTITY_INVALID");
    const lineId = canonicalLineIdentity(line.id);
    const matches = terms.lines?.filter(l => canonicalLineIdentity(l.id) === lineId) || [];
    if (matches.length > 1) throw Error("LINE_IDENTITY_CONFLICT");
    const old = matches[0];
    const pid = line.product?.legacyResourceId ? String(line.product.legacyResourceId) : null;
    // product=null is also possible for deleted products. Never infer custom from this alone.
    const kind = pid ? "product" : old?.kind === "custom" ? "custom" : "unknown";
    const eligible = old?.eligible ?? true;
    let verified = !terms.excludedTags?.length;
    if (old) verified = old.eligibilityVerified;
    // A later product tag is not historical evidence for a newly added line.
    // Such a line remains review-only until its purchase-time classification is captured.
    else if (terms.excludedTags?.length) verified = false;
    return { id: lineId, productId: pid, kind, eligible, eligibilityVerified: verified,
      productLookupFailed: !pid && old?.kind === "product" && terms.basis === "legacy_eligible_lines",
      remainingNet: amount(line.originalUnitPriceSet?.shopMoney?.amount) * line.currentQuantity };
  });
  const transactions: Transaction[] = order.transactions.map((t: ApiTransaction) => {
    if (t.amountSet?.shopMoney?.currencyCode !== "JPY") throw Error("CURRENCY_REVIEW");
    return { id: String(t.id), kind: String(t.kind), status: String(t.status), amount: amount(t.amountSet.shopMoney.amount), ...(t.parentTransaction?.id ? { parentId: String(t.parentTransaction.id) } : {}) };
  });
  const total = amount(order.currentTotalPriceSet.shopMoney.amount), subtotal = amount(order.currentSubtotalPriceSet.shopMoney.amount);
  // For excluded-item arithmetic, only accept an exact reconciliation. Discounts/taxes with
  // ambiguous per-line allocation are held, never proportionally guessed or deducted twice.
  const exactLineBasis = lines.reduce((n, l) => n + l.remainingNet, 0) === subtotal;
  const reversalEvidence = includeReversal ? reversalFacts(order, transactions) : undefined;
  let pointDiscountDeduction = 0;
  let pointDiscountPolicySafe = terms.pointDiscountPolicy === "none";
  if (terms.pointDiscountPolicy === "legacy_point_discount_review" && !order.edited && reversalEvidence?.complete &&
      (terms.basis === "legacy_total" || terms.basis === "legacy_subtotal") &&
      order.totalPriceSet?.shopMoney.currencyCode === "JPY" && order.subtotalPriceSet?.shopMoney.currencyCode === "JPY") {
    const pointDiscounts = reversalEvidence.discounts.filter(d=>d.redemptionId.startsWith("POINT-"));
    const original = pointDiscounts.reduce((n,d)=>n+d.originalDiscountAmount,0);
    const returned = pointDiscounts.reduce((n,d)=>n+d.refundedDiscountAmount,0);
    const oldSubtotal = amount(order.subtotalPriceSet.shopMoney.amount), oldTotal = amount(order.totalPriceSet.shopMoney.amount);
    const originalBase = terms.basis === "legacy_total" ? oldTotal : oldSubtotal > 0 ? oldSubtotal : oldTotal;
    if (oldSubtotal >= 0 && oldTotal >= 0 && pointDiscounts.length > 0 && pointDiscounts.every(d=>d.allocationVerified) &&
        Number.isSafeInteger(original) && original > 0 && Number.isSafeInteger(returned) && returned <= original &&
        Math.max(originalBase-original,0) === terms.originalBase) {
      pointDiscountDeduction = original-returned; pointDiscountPolicySafe = true;
    }
  }
  const committedEdit = topic === "orders/edited" && !!order.edited && !!committedAt &&
    Number.isFinite(Date.parse(committedAt)) && Date.parse(committedAt) === Date.parse(order.updatedAt);
  const refundAllocationVerified = order.refunds.every((r: ApiRefund) => r.refundLineItems.nodes.length > 0 &&
    r.transactions.nodes.length > 0 && r.transactions.nodes.every((t: ApiTransaction) => t.kind === "REFUND" && t.status === "SUCCESS" && t.amountSet?.shopMoney?.currencyCode === "JPY") &&
    r.refundLineItems.nodes.every((l: { subtotalSet: Money }) => l.subtotalSet?.shopMoney?.currencyCode === "JPY") &&
    r.transactions.nodes.reduce((n: number, t: ApiTransaction) => n + amount(t.amountSet.shopMoney.amount), 0) ===
    r.refundLineItems.nodes.reduce((n: number, l: { subtotalSet: Money }) => n + amount(l.subtotalSet.shopMoney.amount), 0));
  return { ...identity, ...(reversalEvidence ? { reversalEvidence } : {}), updatedAt: String(order.updatedAt), fetchedAt: new Date().toISOString(), complete: true,
    currency: order.currencyCode, currentTotal: total, currentSubtotal: subtotal, pointDiscountDeduction,
    lines: terms.basis === "legacy_eligible_lines" ? lines : lines.map(l => ({ ...l, remainingNet: 0 })),
    transactions, outstanding: amount(order.totalOutstandingSet.shopMoney.amount),
    // edited is historical and cannot prove the latest change was a committed edit.
    committedEdit, refundChange: topic === "refunds/create" || order.refunds.length > 0,
    cancelled: !!order.cancelledAt, fullyRefunded: order.displayFinancialStatus === "REFUNDED",
    monetaryBasisVerified: pointDiscountPolicySafe && (committedEdit || refundAllocationVerified) && (terms.basis !== "legacy_eligible_lines" || exactLineBasis) };
}

// No personal data, token, full webhook or customer contact fields are requested.
function reversalFacts(order: ApiOrder, transactions: Transaction[]): ReversalSnapshotEvidence {
  const captured = transactions.filter(t => ["SALE", "CAPTURE"].includes(t.kind) && t.status === "SUCCESS").reduce((n,t)=>n+t.amount,0);
  const refunded = transactions.filter(t => t.kind === "REFUND" && t.status === "SUCCESS").reduce((n,t)=>n+t.amount,0);
  const discounts: ReversalSnapshotEvidence["discounts"] = [];
  const apps = order.discountApplications;
  let complete = !!apps?.nodes && !apps.pageInfo?.hasNextPage;
  const refundIds = new Set(order.refunds.map(r => r.id));
  if (refundIds.size !== order.refunds.length) complete = false;
  for (const app of apps?.nodes || []) {
    if (!app.code) continue;
    let original = 0, returned = 0, verified = !order.edited;
    for (const line of order.lineItems.nodes) {
      if (!Array.isArray(line.discountAllocations)) { verified = false; continue; }
      const allocations = line.discountAllocations.filter(a => a.discountApplication.index === app.index);
      let allocated = 0;
      for (const a of allocations) {
        if (a.allocatedAmountSet.shopMoney.currencyCode !== "JPY") { verified = false; continue; }
        allocated += amount(a.allocatedAmountSet.shopMoney.amount);
      }
      if (allocated === 0) continue;
      if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0 || allocated < 0) { verified = false; continue; }
      const refs = order.refunds.filter(r => r.refundLineItems.nodes.some(l => l.lineItem.id === line.id));
      const qty = refs.reduce((n,r)=>n+r.refundLineItems.nodes.filter(l=>l.lineItem.id===line.id).reduce((q,l)=>q+l.quantity,0),0);
      if (!Number.isSafeInteger(qty) || qty < 0 || qty > line.quantity || refs.some(r=>!r.transactions.nodes.length || r.transactions.nodes.some(t=>t.kind!=="REFUND" || t.status!=="SUCCESS"))) { verified = false; continue; }
      const numerator = BigInt(allocated) * BigInt(qty), denominator = BigInt(line.quantity);
      if (numerator % denominator !== BigInt(0)) verified = false;
      original += allocated; returned += Number(numerator / denominator);
    }
    if (!Number.isSafeInteger(original) || !Number.isSafeInteger(returned)) verified = false;
    discounts.push({ redemptionId: app.code, originalDiscountAmount: original, refundedDiscountAmount: returned, allocationVerified: verified });
  }
  return { complete, verified: complete, cancelledAt: order.cancelledAt,
    successfulCapturedAmount: captured, successfulRefundedAmount: refunded,
    pendingRefund: transactions.some(t=>t.kind==="REFUND" && ["PENDING","UNKNOWN","AWAITING_RESPONSE"].includes(t.status)),
    voidConfirmed: captured===0 && transactions.some(t=>t.kind==="AUTHORIZATION" && t.status==="SUCCESS") &&
      transactions.filter(t=>t.kind==="AUTHORIZATION" && t.status==="SUCCESS").every(a=>transactions.some(v=>v.kind==="VOID" && v.status==="SUCCESS" && v.parentId===a.id && v.amount===a.amount)) &&
      !transactions.some(t=>["SALE","CAPTURE","AUTHORIZATION"].includes(t.kind) && ["PENDING","AWAITING_RESPONSE","UNKNOWN"].includes(t.status)),
    neverCapturedConfirmed: captured===0 && !transactions.some(t=>["SALE","CAPTURE","AUTHORIZATION"].includes(t.kind) && ["SUCCESS","PENDING","AWAITING_RESPONSE","UNKNOWN"].includes(t.status)), discounts };
}
