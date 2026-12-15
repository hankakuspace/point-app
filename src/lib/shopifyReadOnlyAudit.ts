import type { Firestore } from "firebase-admin/firestore";
import { adjustmentLogId } from "./adminPointAdjustment";

export const AUDIT_VERSION = "2026-10";
export const FORMAL_CLIENT_ID = "28a49457fb29322fdd08c6a6186c4905";
type Input = { shop: string; mode: "order" | "webhooks"; orderId?: string; manualOperationId?: string;
  manualOrderReferenceConfirmed?: true; referenceRate?: number };
type Money = { shopMoney: { amount: string; currencyCode: string } };
type Page = { hasNextPage: boolean; endCursor?: string | null };
type Connection<T> = { nodes: T[]; pageInfo: Page };
type Transaction = { id: string; parentTransaction: { id: string } | null; kind: string; status: string; amountSet: Money };
type Allocation = { allocatedAmountSet: Money; discountApplication: { index: number } };
type Line = { discountAllocations: Allocation[]; id: string; quantity: number; currentQuantity: number; originalUnitPriceSet: Money;
  discountedTotalSet: Money; totalDiscountSet: Money; product: { legacyResourceId: string; tags: string[] } | null };
type Refund = { id: string; refundLineItems: Connection<{ quantity: number; lineItem: { id: string }; subtotalSet: Money }>;
  transactions: Connection<Transaction> };
type Order = { legacyResourceId: string; updatedAt: string; currencyCode: string; edited: boolean;
  cancelledAt: string | null; displayFinancialStatus: string; customer: { legacyResourceId: string } | null;
  totalPriceSet: Money; subtotalPriceSet: Money; discountApplications: Connection<{ index: number; code?: string }>;
  currentTotalPriceSet: Money; currentSubtotalPriceSet: Money; currentShippingPriceSet: Money;
  currentTotalTaxSet: Money; currentTotalDiscountsSet: Money; totalOutstandingSet: Money;
  lineItems: Connection<Line>; transactions: Transaction[]; refunds: Refund[] };
type Subscription = { topic: string; uri: string; apiVersion: { handle: string } };
export type AuditResult = { ok: boolean; requestedVersion: string; effectiveVersions: string[];
  responses: Array<{ status: number; effectiveVersion: string | null }>; error?: string;
  graphqlError: boolean; order?: { total: number; subtotal: number; shipping: number; tax: number; discount: number;
    outstanding: number; lineCount: number; productUnavailableCount: number; productTagsAvailable: boolean;
    refundCount: number; transactionCount: number; successfulRefund: number; edited: boolean; paginationComplete: boolean;
    quantityValid: boolean; lineAmountsValid: boolean; refundAllocationMatches: boolean; customClassification: "not_inferred_from_null_product";
    referenceDifference: number | null; referenceTarget: number | null; appliedOrderPoints: number;
    manualReferenceVerified: boolean; manualReferencesComplete: boolean; rateSource: "purchase_record" | "operator_reference" | "unavailable";
    reversalCompatibility: { fieldsAvailable: boolean; originalAmountsValid: boolean; discountApplicationsComplete: boolean; discountAllocationValid: boolean; transactionIdentityValid: boolean; parentReferencesValid: boolean; refundIdentityValid: boolean; discountApplicationCount: number; allocationCount: number; parentLinkCount: number };
    purchaseConditionsComplete: boolean; automaticAdjustmentAllowed: false; reviewRequired: true };
  webhooks?: { entries: Array<{ topic: string; host: string; apiVersion: string; count: number }>;
    complete: boolean; duplicateCount: number; nonFormalHostCount: number; appConfigurationIncluded: false } };
export function parseAuditInput(value: unknown): Input {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("INVALID_INPUT");
  const x = value as Record<string, unknown>;
  if (Object.keys(x).some(k => !["shop", "mode", "orderId", "manualOperationId", "manualOrderReferenceConfirmed", "referenceRate"].includes(k)) ||
      typeof x.shop !== "string" || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(x.shop) || !["order", "webhooks"].includes(String(x.mode))) throw Error("INVALID_INPUT");
  if (x.mode === "webhooks" && Object.keys(x).some(k => !["shop", "mode"].includes(k))) throw Error("INVALID_INPUT");
  if (x.mode === "order" && (typeof x.orderId !== "string" || !/^[1-9][0-9]{0,19}$/.test(x.orderId))) throw Error("INVALID_INPUT");
  if (x.manualOperationId !== undefined) {
    adjustmentLogId(x.shop, x.manualOperationId);
    if (x.manualOrderReferenceConfirmed !== true) throw Error("MANUAL_REFERENCE_REQUIRED");
  } else if (x.manualOrderReferenceConfirmed !== undefined) throw Error("INVALID_INPUT");
  if (x.referenceRate !== undefined && (typeof x.referenceRate !== "number" || !Number.isFinite(x.referenceRate) || x.referenceRate <= 0 || x.referenceRate > 1)) throw Error("INVALID_INPUT");
  return x as Input;
}
const moneyFields = "shopMoney{amount currencyCode}";
const ORDER_QUERY = `query PointManReadOnlyOrder($id:ID!,$after:String){order(id:$id){legacyResourceId updatedAt currencyCode edited cancelledAt displayFinancialStatus customer{legacyResourceId}
 totalPriceSet{${moneyFields}} subtotalPriceSet{${moneyFields}} discountApplications(first:250){nodes{index ... on DiscountCodeApplication{code}}pageInfo{hasNextPage}}
 currentTotalPriceSet{${moneyFields}} currentSubtotalPriceSet{${moneyFields}} currentShippingPriceSet{${moneyFields}}
 currentTotalTaxSet{${moneyFields}} currentTotalDiscountsSet{${moneyFields}} totalOutstandingSet{${moneyFields}}
 lineItems(first:100,after:$after){nodes{id discountAllocations{allocatedAmountSet{${moneyFields}} discountApplication{index}} quantity currentQuantity originalUnitPriceSet{${moneyFields}} discountedTotalSet{${moneyFields}} totalDiscountSet{${moneyFields}} product{legacyResourceId tags}}pageInfo{hasNextPage endCursor}}
 transactions(first:250){id parentTransaction{id} kind status amountSet{${moneyFields}}}
 refunds{id refundLineItems(first:100){nodes{quantity lineItem{id} subtotalSet{${moneyFields}}}pageInfo{hasNextPage}} transactions(first:100){nodes{id parentTransaction{id} kind status amountSet{${moneyFields}}}pageInfo{hasNextPage}}}}}`;
const WEBHOOK_QUERY = `query PointManReadOnlySubscriptions($after:String){webhookSubscriptions(first:100,after:$after){nodes{topic uri apiVersion{handle}}pageInfo{hasNextPage endCursor}}}`;
function amount(value: Money): number {
  const v = value?.shopMoney;
  if (v?.currencyCode !== "JPY" || typeof v.amount !== "string" || !/^-?[0-9]+(?:\.0+)?$/.test(v.amount) || !Number.isSafeInteger(Number(v.amount))) throw Error("AMOUNT_OR_CURRENCY_REVIEW");
  return Number(v.amount);
}
export async function runShopifyReadOnlyAudit(input: Input, deps: { db: Firestore; getAccessToken(shop: string): Promise<string>; fetch: typeof fetch }): Promise<AuditResult> {
  // Validate again: callers cannot inject an arbitrary query, URL, version or shop host.
  input = parseAuditInput(input);
  const result: AuditResult = { ok: false, requestedVersion: AUDIT_VERSION, effectiveVersions: [], responses: [], graphqlError: false };
  try {
    let purchase: FirebaseFirestore.DocumentData | undefined;
    if (input.mode === "order") {
      purchase = (await deps.db.collection("point_logs").doc("purchase_" + input.orderId).get()).data();
      if (!purchase || purchase.shop !== input.shop || String(purchase.orderId) !== input.orderId || purchase.reason !== "purchase" || purchase.type !== "add") throw Error("ORDER_OWNERSHIP_REVIEW");
    }
    if (purchase) {
      const customerId = String(purchase.customerDocId || purchase.customerId || "");
      if (!customerId || customerId.includes("/") || !/^[1-9][0-9]*$/.test(String(purchase.customerId))) throw Error("ORDER_OWNERSHIP_REVIEW");
      const customer = (await deps.db.collection("customers").doc(customerId).get()).data();
      if (!customer || customer.shop !== input.shop) throw Error("ORDER_OWNERSHIP_REVIEW");
    }
    const accessToken = await deps.getAccessToken(input.shop);
    const request = async <T,>(query: string, variables: Record<string, unknown>): Promise<T> => {
      const response = await deps.fetch(`https://${input.shop}/admin/api/${AUDIT_VERSION}/graphql.json`, {
        method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken }, body: JSON.stringify({ query, variables }),
      });
      const header = response.headers.get("x-shopify-api-version");
      const effective = /^\d{4}-\d{2}$/.test(header || "") ? header : null;
      result.responses.push({ status: response.status, effectiveVersion: effective });
      if (effective && !result.effectiveVersions.includes(effective)) result.effectiveVersions.push(effective);
      if (!response.ok) throw Error(response.status === 403 ? "SHOPIFY_FORBIDDEN_REVIEW" : response.status === 429 ? "SHOPIFY_THROTTLED" : "SHOPIFY_HTTP_REVIEW");
      const body = await response.json();
      if (body.errors) { result.graphqlError = true; throw Error("SHOPIFY_GRAPHQL_REVIEW"); }
      if (effective !== AUDIT_VERSION) throw Error("EFFECTIVE_VERSION_REVIEW");
      if (!body.data) throw Error("SHOPIFY_DATA_REVIEW");
      return body.data as T;
    };
    if (input.mode === "webhooks") {
      const entries = new Map<string, { topic: string; host: string; apiVersion: string; count: number }>();
      let cursor: string | null = null, complete = false;
      for (let page = 0; page < 10; page++) {
        const data = await request<{ webhookSubscriptions: Connection<Subscription> }>(WEBHOOK_QUERY, { after: cursor });
        const c = data.webhookSubscriptions;
        if (!Array.isArray(c?.nodes) || typeof c.pageInfo?.hasNextPage !== "boolean") throw Error("SHOPIFY_DATA_REVIEW");
        for (const s of c.nodes) {
          const uri = new URL(s.uri); // Never emit URL credentials, query, fragment or path.
          if (uri.username || uri.password) throw Error("WEBHOOK_DESTINATION_REVIEW");
          const host = uri.protocol === "https:" ? uri.hostname : "non_http_destination";
          const topic = /^[A-Z_]{1,80}$/.test(s.topic) ? s.topic : "OTHER";
          const apiVersion = /^\d{4}-\d{2}$/.test(s.apiVersion?.handle) ? s.apiVersion.handle : "unknown";
          const key = JSON.stringify([topic, host, apiVersion, s.uri]); // Duplicate identity stays server-private.
          const row = entries.get(key); if (row) row.count++; else entries.set(key, { topic, host, apiVersion, count: 1 });
        }
        if (!c.pageInfo.hasNextPage) { complete = true; break; }
        if (!c.pageInfo.endCursor || c.pageInfo.endCursor === cursor) throw Error("PAGINATION_REVIEW");
        cursor = c.pageInfo.endCursor;
      }
      result.webhooks = { entries: [...entries.values()], complete, duplicateCount: [...entries.values()].reduce((n, x) => n + x.count - 1, 0),
        nonFormalHostCount: [...entries.values()].filter(x => x.host !== "point-app-gamma.vercel.app").reduce((n, x) => n + x.count, 0), appConfigurationIncluded: false };
      if (!complete) throw Error("PAGINATION_REVIEW");
    } else {
      let order: Order | undefined, cursor: string | null = null, complete = false;
      const lines: Line[] = [], seen = new Set<string>();
      for (let page = 0; page < 10; page++) {
        const data = await request<{ order: Order | null }>(ORDER_QUERY, { id: "gid://shopify/Order/" + input.orderId, after: cursor });
        const current = data.order;
        if (!current || String(current.legacyResourceId) !== input.orderId || String(current.customer?.legacyResourceId) !== String(purchase!.customerId)) throw Error("ORDER_OWNERSHIP_REVIEW");
        if (order && current.updatedAt !== order.updatedAt) throw Error("ORDER_CHANGED_REVIEW");
        order = current;
        if (!Array.isArray(current.lineItems?.nodes) || typeof current.lineItems.pageInfo?.hasNextPage !== "boolean") throw Error("SHOPIFY_DATA_REVIEW");
        for (const l of current.lineItems.nodes) { if (!l.id || seen.has(l.id)) throw Error("PAGINATION_REVIEW"); seen.add(l.id); lines.push(l); }
        if (!current.lineItems.pageInfo.hasNextPage) { complete = true; break; }
        if (!current.lineItems.pageInfo.endCursor || current.lineItems.pageInfo.endCursor === cursor) throw Error("PAGINATION_REVIEW");
        cursor = current.lineItems.pageInfo.endCursor;
      }
      if (!order || !Array.isArray(order.transactions) || !Array.isArray(order.refunds)) throw Error("SHOPIFY_DATA_REVIEW");
      if (order.transactions.length >= 250 || order.refunds.length > 20 || order.refunds.some(f => !Array.isArray(f.refundLineItems?.nodes) || !Array.isArray(f.transactions?.nodes) || f.refundLineItems.pageInfo?.hasNextPage !== false || f.transactions.pageInfo?.hasNextPage !== false)) complete = false;
      const total = amount(order.currentTotalPriceSet), subtotal = amount(order.currentSubtotalPriceSet), shipping = amount(order.currentShippingPriceSet), tax = amount(order.currentTotalTaxSet), discount = amount(order.currentTotalDiscountsSet), outstanding = amount(order.totalOutstandingSet);
      order.transactions.forEach(t => amount(t.amountSet));
      const refundAllocationMatches = order.refunds.every(f => f.refundLineItems.nodes.length > 0 && f.transactions.nodes.length > 0 && f.transactions.nodes.every(t => t.kind === "REFUND" && t.status === "SUCCESS") &&
        f.refundLineItems.nodes.reduce((n, l) => n + amount(l.subtotalSet), 0) === f.transactions.nodes.reduce((n, t) => n + amount(t.amountSet), 0));
      const quantityValid = lines.every(l => Number.isSafeInteger(l.quantity) && Number.isSafeInteger(l.currentQuantity) && l.quantity >= l.currentQuantity && l.currentQuantity >= 0);
      const lineAmountsValid = lines.every(l => [l.originalUnitPriceSet, l.discountedTotalSet, l.totalDiscountSet].every(v => amount(v) >= 0));
      // Fixed, anonymous compatibility evidence only; never return discount codes, IDs or raw payloads.
      const validMoney = (v: Money) => { try { return amount(v) >= 0; } catch { return false; } };
      const apps = order.discountApplications;
      const txs = [...order.transactions, ...order.refunds.flatMap(f => f.transactions.nodes)];
      const idValid = (id: unknown) => typeof id === "string" && /^gid:\/\/shopify\/OrderTransaction\/[1-9][0-9]*$/.test(id);
      const fieldsAvailable = !!order.totalPriceSet && !!order.subtotalPriceSet && Array.isArray(apps?.nodes) && typeof apps?.pageInfo?.hasNextPage === "boolean" &&
        lines.every(l => Array.isArray(l.discountAllocations)) && txs.every(t => idValid(t.id) && Object.hasOwn(t, "parentTransaction")) &&
        order.refunds.every(f => typeof f.id === "string" && /^gid:\/\/shopify\/Refund\/[1-9][0-9]*$/.test(f.id));
      const indices = (apps?.nodes || []).map(a => a.index);
      const allocations = lines.flatMap(l => l.discountAllocations || []);
      const transactionIds = new Set(order.transactions.map(t => t.id));
      const sameTransaction = (a: Transaction, b: Transaction) => a.kind === b.kind && a.status === b.status && amount(a.amountSet) === amount(b.amountSet) && a.parentTransaction?.id === b.parentTransaction?.id;
      const reversalCompatibility = {
        fieldsAvailable,
        originalAmountsValid: validMoney(order.totalPriceSet) && validMoney(order.subtotalPriceSet) && amount(order.totalPriceSet) >= amount(order.subtotalPriceSet),
        discountApplicationsComplete: apps?.pageInfo?.hasNextPage === false && indices.every(i => Number.isSafeInteger(i) && i >= 0) && new Set(indices).size === indices.length,
        discountAllocationValid: lines.every(l => Array.isArray(l.discountAllocations)) && allocations.every(a => validMoney(a.allocatedAmountSet) && indices.includes(a.discountApplication?.index)),
        transactionIdentityValid: txs.every(t => idValid(t.id)) && transactionIds.size === order.transactions.length && order.refunds.every(f => new Set(f.transactions.nodes.map(t => t.id)).size === f.transactions.nodes.length) &&
          txs.every(t => txs.filter(other => other.id === t.id).every(other => sameTransaction(t, other))),
        parentReferencesValid: txs.every(t => Object.hasOwn(t, "parentTransaction") && (t.parentTransaction === null || (idValid(t.parentTransaction?.id) && t.parentTransaction.id !== t.id && transactionIds.has(t.parentTransaction.id)))),
        refundIdentityValid: order.refunds.every(f => typeof f.id === "string" && /^gid:\/\/shopify\/Refund\/[1-9][0-9]*$/.test(f.id)) && new Set(order.refunds.map(f => f.id)).size === order.refunds.length,
        discountApplicationCount: indices.length, allocationCount: allocations.length, parentLinkCount: txs.filter(t => t.parentTransaction?.id).length,
      };
      if (apps?.pageInfo?.hasNextPage !== false) complete = false;
      let applied = Number(purchase!.orderAdjustment?.appliedPoints ?? purchase!.points), manualVerified = false;
      if (!Number.isSafeInteger(applied) || applied < 0) throw Error("PURCHASE_POINTS_REVIEW");
      if (input.manualOperationId) {
        const m = (await deps.db.collection("point_logs").doc(adjustmentLogId(input.shop, input.manualOperationId)).get()).data();
        if (!m || m.shop !== input.shop || String(m.customerId) !== String(purchase!.customerDocId || purchase!.customerId) || m.reasonCode !== "admin_edit" || !["add", "use"].includes(m.type) || !Number.isSafeInteger(m.points) || m.points <= 0 || (m.orderId && String(m.orderId) !== input.orderId)) throw Error("MANUAL_REFERENCE_REVIEW");
        if (!purchase!.orderAdjustment) applied += m.type === "use" ? -m.points : m.points; manualVerified = true;
      }
      // Do not silently ignore a separate customer-level manual adjustment.
      const refs = new Set<string>(), values: Array<string | number> = [...new Set([String(purchase!.customerId), String(purchase!.customerDocId || purchase!.customerId)])];
      for (const v of [...values]) if (/^[1-9][0-9]*$/.test(String(v)) && Number.isSafeInteger(Number(v))) values.push(Number(v));
      let manualReferencesComplete = true;
      for (const value of values) {
        const logs = await deps.db.collection("point_logs").where("shop", "==", input.shop).where("customerId", "==", value).select("reasonCode", "reason").limit(101).get();
        if (logs.size > 100) manualReferencesComplete = false;
        for (const log of logs.docs) if (log.data().reasonCode === "admin_edit" || log.data().reason === "admin_edit") refs.add(log.id);
      }
      const linkedId = input.manualOperationId ? adjustmentLogId(input.shop, input.manualOperationId) : null;
      if ([...refs].some(id => id !== linkedId)) manualReferencesComplete = false;
      const savedRate = purchase!.pointRate;
      const rate = typeof savedRate === "number" && savedRate > 0 && savedRate <= 1 ? savedRate : input.referenceRate;
      const base = purchase!.includeShipping === true ? total : purchase!.includeShipping === false ? subtotal : total === subtotal ? total : null;
      const calculationSafe = !purchase!.orderAdjustment && lines.length > 0 && total > 0 && manualReferencesComplete && complete && quantityValid && lineAmountsValid && order.currencyCode === "JPY" && !order.cancelledAt && order.displayFinancialStatus !== "REFUNDED" && outstanding <= 0 && (!order.refunds.length || refundAllocationMatches);
      const target = calculationSafe && rate !== undefined && base !== null ? Math.floor(base * rate) : null;
      result.order = { total, subtotal, shipping, tax, discount, outstanding, lineCount: lines.length,
        productUnavailableCount: lines.filter(l => !l.product).length, productTagsAvailable: lines.every(l => !l.product || Array.isArray(l.product.tags)),
        refundCount: order.refunds.length, transactionCount: order.transactions.length,
        successfulRefund: order.transactions.filter(t => t.kind === "REFUND" && t.status === "SUCCESS").reduce((n, t) => n + amount(t.amountSet), 0),
        edited: order.edited === true, paginationComplete: complete, quantityValid, lineAmountsValid, refundAllocationMatches,
        customClassification: "not_inferred_from_null_product", referenceDifference: target === null ? null : target - applied,
        referenceTarget: target, appliedOrderPoints: applied, manualReferenceVerified: manualVerified, manualReferencesComplete,
        rateSource: typeof savedRate === "number" && savedRate > 0 && savedRate <= 1 ? "purchase_record" : input.referenceRate ? "operator_reference" : "unavailable",
        purchaseConditionsComplete: purchase!.orderAdjustment?.purchaseConditions?.verified === true,
        reversalCompatibility, automaticAdjustmentAllowed: false, reviewRequired: true };
      if (!complete) throw Error("PAGINATION_REVIEW");
    }
    result.ok = true;
  } catch (error) {
    const allowed = ["ORDER_OWNERSHIP_REVIEW", "PURCHASE_POINTS_REVIEW", "MANUAL_REFERENCE_REVIEW", "SHOPIFY_FORBIDDEN_REVIEW", "SHOPIFY_THROTTLED", "SHOPIFY_HTTP_REVIEW", "SHOPIFY_GRAPHQL_REVIEW", "EFFECTIVE_VERSION_REVIEW", "SHOPIFY_DATA_REVIEW", "PAGINATION_REVIEW", "ORDER_CHANGED_REVIEW", "AMOUNT_OR_CURRENCY_REVIEW", "WEBHOOK_DESTINATION_REVIEW"];
    result.error = error instanceof Error && allowed.includes(error.message) ? error.message : "AUDIT_UNAVAILABLE";
  }
  return result;
}
