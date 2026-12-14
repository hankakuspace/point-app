import type { OrderIdentity, OrderSnapshot, PurchaseTerms, RemainingLine, Transaction } from "./orderPointRecalculation";
export type QueryAPI = (query: string, variables: Record<string, unknown>, shop: string) => Promise<Record<string, unknown>>;
type Money = { shopMoney: { amount: string; currencyCode: string } };
type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean } };
type ApiTransaction = { id: string; kind: string; status: string; amountSet: Money };
type ApiLine = { id: string; quantity: number; currentQuantity: number; originalUnitPriceSet: Money;
  product: { legacyResourceId: string } | null };
type ApiRefund = { id: string; refundLineItems: Connection<{ quantity: number; lineItem: { id: string }; subtotalSet: Money }>;
  transactions: Connection<ApiTransaction> };
type ApiOrder = { legacyResourceId: string; updatedAt: string; currencyCode: string; edited: boolean;
  cancelledAt: string | null; displayFinancialStatus: string; customer: { legacyResourceId: string } | null;
  currentTotalPriceSet: Money; currentSubtotalPriceSet: Money; totalOutstandingSet: Money;
  lineItems: Connection<ApiLine>; transactions: ApiTransaction[]; refunds: ApiRefund[] };
const amount = (v: unknown) => {
  if (typeof v !== "string" || !/^-?[0-9]+(?:\.0+)?$/.test(v) || !Number.isSafeInteger(Number(v))) throw Error("UNVERIFIED_JPY_AMOUNT");
  return Number(v);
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
  topic: string, committedAt?: string): Promise<OrderSnapshot> {
  const data = await queryAPI(QUERY, { id: "gid://shopify/Order/" + identity.orderId }, identity.shop);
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
    const old = terms.lines?.find(l => l.id === line.id);
    const pid = line.product?.legacyResourceId ? String(line.product.legacyResourceId) : null;
    // product=null is also possible for deleted products. Never infer custom from this alone.
    const kind = pid ? "product" : old?.kind === "custom" ? "custom" : "unknown";
    const eligible = old?.eligible ?? true;
    let verified = !terms.excludedTags?.length;
    if (old) verified = old.eligibilityVerified;
    // A later product tag is not historical evidence for a newly added line.
    // Such a line remains review-only until its purchase-time classification is captured.
    else if (terms.excludedTags?.length) verified = false;
    return { id: String(line.id), productId: pid, kind, eligible, eligibilityVerified: verified,
      productLookupFailed: !pid && old?.kind === "product" && terms.basis === "legacy_eligible_lines",
      remainingNet: amount(line.originalUnitPriceSet?.shopMoney?.amount) * line.currentQuantity };
  });
  const transactions: Transaction[] = order.transactions.map((t: ApiTransaction) => {
    if (t.amountSet?.shopMoney?.currencyCode !== "JPY") throw Error("CURRENCY_REVIEW");
    return { id: String(t.id), kind: String(t.kind), status: String(t.status), amount: amount(t.amountSet.shopMoney.amount) };
  });
  const total = amount(order.currentTotalPriceSet.shopMoney.amount), subtotal = amount(order.currentSubtotalPriceSet.shopMoney.amount);
  // For excluded-item arithmetic, only accept an exact reconciliation. Discounts/taxes with
  // ambiguous per-line allocation are held, never proportionally guessed or deducted twice.
  const exactLineBasis = lines.reduce((n, l) => n + l.remainingNet, 0) === subtotal;
  const pointDiscountPolicySafe = terms.pointDiscountPolicy === "none";
  const committedEdit = topic === "orders/edited" && !!order.edited && !!committedAt &&
    Number.isFinite(Date.parse(committedAt)) && Date.parse(committedAt) === Date.parse(order.updatedAt);
  const refundAllocationVerified = order.refunds.every((r: ApiRefund) => r.refundLineItems.nodes.length > 0 &&
    r.transactions.nodes.length > 0 && r.transactions.nodes.every((t: ApiTransaction) => t.kind === "REFUND" && t.status === "SUCCESS" && t.amountSet?.shopMoney?.currencyCode === "JPY") &&
    r.refundLineItems.nodes.every((l: { subtotalSet: Money }) => l.subtotalSet?.shopMoney?.currencyCode === "JPY") &&
    r.transactions.nodes.reduce((n: number, t: ApiTransaction) => n + amount(t.amountSet.shopMoney.amount), 0) ===
    r.refundLineItems.nodes.reduce((n: number, l: { subtotalSet: Money }) => n + amount(l.subtotalSet.shopMoney.amount), 0));
  return { ...identity, updatedAt: String(order.updatedAt), fetchedAt: new Date().toISOString(), complete: true,
    currency: order.currencyCode, currentTotal: total, currentSubtotal: subtotal, pointDiscountDeduction: 0,
    lines: terms.basis === "legacy_eligible_lines" ? lines : lines.map(l => ({ ...l, remainingNet: 0 })),
    transactions, outstanding: amount(order.totalOutstandingSet.shopMoney.amount),
    // edited is historical and cannot prove the latest change was a committed edit.
    committedEdit, refundChange: topic === "refunds/create" || order.refunds.length > 0,
    cancelled: !!order.cancelledAt, fullyRefunded: order.displayFinancialStatus === "REFUNDED",
    monetaryBasisVerified: pointDiscountPolicySafe && (committedEdit || refundAllocationVerified) && (terms.basis !== "legacy_eligible_lines" || exactLineBasis) };
}
