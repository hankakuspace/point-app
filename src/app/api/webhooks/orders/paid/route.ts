import { orderPointChangeHandler } from "@/lib/orderPointChangeHandler";
import { assertPointUpdatesActive } from "@/lib/pointUpdateControl";
// src/app/api/webhooks/orders/paid/route.ts
import crypto from "crypto";
import { NextResponse } from "next/server";
import { db } from "@/lib/firebaseAdmin";
import { callShopifyAdminAPI } from "@/lib/shopify";
import { getPointSettings } from "@/lib/point-settings";

type ShopifyOrderPaidPayload = {
  id?: number | string;
  email?: string;
  total_price?: string;
  subtotal_price?: string;
  financial_status?: string;
  currency?: string;
  discount_codes?: Array<{
    code?: string;
    amount?: string;
    type?: string;
  }>;
  line_items?: Array<{
    id?: number | string;
    product_id?: number | string | null;
    price?: string;
    quantity?: number | string;
    total_discount?: string;
    pre_tax_price?: string;
  }>;
  customer?: {
    id?: number | string;
    email?: string;
  } | null;
};

function verifyShopifyWebhook(rawBody: string, hmacHeader: string | null) {
  const secret = process.env.SHOPIFY_API_SECRET;

  if (!secret || !hmacHeader) {
    return false;
  }

  const digest = crypto
    .createHmac("sha256", secret)
    .update(rawBody, "utf8")
    .digest("base64");

  const digestBuffer = Buffer.from(digest, "utf8");
  const hmacBuffer = Buffer.from(hmacHeader, "utf8");

  if (digestBuffer.length !== hmacBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(digestBuffer, hmacBuffer);
}

function normalizeTag(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}

function parsePrice(value: unknown) {
  const parsed = Number.parseFloat(String(value ?? "0"));

  return Number.isFinite(parsed) ? parsed : 0;
}

function calculateLineItemSubtotal(lineItem: NonNullable<ShopifyOrderPaidPayload["line_items"]>[number]) {
  const preTaxPrice = parsePrice(lineItem.pre_tax_price);

  if (preTaxPrice > 0) {
    return preTaxPrice;
  }

  const price = parsePrice(lineItem.price);
  const quantity = parsePrice(lineItem.quantity || 1);
  const totalDiscount = parsePrice(lineItem.total_discount);

  return Math.max(price * quantity - totalDiscount, 0);
}

function getProductNumericIdFromGid(gid: string) {
  return gid.split("/").pop() || gid;
}

async function fetchProductTagsByIds(productIds: string[], shop?: string | null) {
  const uniqueProductIds = Array.from(new Set(productIds.filter(Boolean)));

  if (uniqueProductIds.length === 0) {
    return new Map<string, string[]>();
  }

  const query = `
    query ProductTags($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Product {
          id
          tags
        }
      }
    }
  `;

  const data = await callShopifyAdminAPI(
    query,
    {
      ids: uniqueProductIds.map((productId) => `gid://shopify/Product/${productId}`),
    },
    shop || undefined
  );

  const tagsByProductId = new Map<string, string[]>();
  const nodes = Array.isArray(data?.nodes) ? data.nodes : [];

  for (const node of nodes) {
    if (!node?.id) continue;

    const productId = getProductNumericIdFromGid(String(node.id));
    const tags = Array.isArray(node.tags) ? node.tags.map(normalizeTag) : [];

    tagsByProductId.set(productId, tags);
  }

  return tagsByProductId;
}


export async function POST(req: Request) {
  let pendingContext: { shop: string; orderId: string; customerId: string; payload: ShopifyOrderPaidPayload; calculationContext?: { originalCalculationBase: number; pointRate: number } } | null = null;
  try {
    const rawBody = await req.text();
    const hmacHeader = req.headers.get("x-shopify-hmac-sha256");

    if (!verifyShopifyWebhook(rawBody, hmacHeader)) {
      console.warn("Webhook rejected: invalid HMAC");

      return NextResponse.json(
        { success: false, message: "Invalid webhook signature" },
        { status: 401 }
      );
    }

    const payload = JSON.parse(rawBody) as ShopifyOrderPaidPayload;

    const orderId = String(payload.id ?? "").trim();
    const email = String(payload.email ?? payload.customer?.email ?? "")
      .trim()
      .toLowerCase();
    const customerId = String(payload.customer?.id ?? "").trim();
    const totalPrice = Number.parseFloat(String(payload.total_price ?? "0"));
    const subtotalPrice = Number.parseFloat(String(payload.subtotal_price ?? "0"));
    const financialStatus = String(payload.financial_status ?? "")
      .trim()
      .toLowerCase();
    const shopDomain = String(req.headers.get("x-shopify-shop-domain") ?? "")
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shopDomain)) {
      return NextResponse.json({ success: false, message: "Invalid webhook shop" }, { status: 400 });
    }
    if (customerId && (!/^[1-9][0-9]*$/.test(customerId) || !Number.isSafeInteger(Number(customerId)))) {
      return NextResponse.json({ success: false, message: "Invalid customer id" }, { status: 400 });
    }
    const lineItems = Array.isArray(payload.line_items) ? payload.line_items : [];

    const discountCodes = Array.isArray(payload.discount_codes)
      ? payload.discount_codes
          .map((discount) => String(discount.code ?? "").trim())
          .filter(Boolean)
      : [];

    const pointDiscount = Array.isArray(payload.discount_codes)
      ? payload.discount_codes.find((discount) =>
          String(discount.code ?? "").trim().startsWith("POINT-")
        )
      : undefined;

    const pointDiscountCode =
      discountCodes.find((code) => code.startsWith("POINT-")) || "";
    const pointDiscountAmount = parsePrice(pointDiscount?.amount);

    if (!orderId) {
      console.warn("Webhook skipped: missing order id");
      return NextResponse.json(
        { success: false, message: "Missing order id" },
        { status: 400 }
      );
    }

    if (!email && !customerId) {
      console.warn("Webhook skipped: missing customer identifier", { orderId });
      return NextResponse.json(
        { success: false, message: "Missing customer identifier" },
        { status: 400 }
      );
    }

    if (financialStatus && financialStatus !== "paid") {
      console.log("Webhook skipped: financial_status is not paid", {
        orderId,
        financialStatus,
      });
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: "financial_status_not_paid",
      });
    }

    if (!Number.isFinite(totalPrice) || totalPrice < 0 || (totalPrice === 0 && !(pointDiscountCode && pointDiscountAmount > 0))) {
      console.warn("Webhook skipped: invalid total price", { orderId, totalPrice });
      return NextResponse.json(
        { success: false, message: "Invalid total price" },
        { status: 400 }
      );
    }

    // Additional payment on an already recorded order uses the same cumulative calculator.
    // This read/network work is outside the retryable purchase transaction.
    if (req.headers.get("x-shopify-topic") === "orders/paid") {
      const existing = await db.collection("point_logs").doc(`purchase_${orderId}`).get();
      if (existing.data()?.orderAdjustment?.purchaseConditions?.verified) {
        return orderPointChangeHandler(db, callShopifyAdminAPI)(new Request(req.url, {
          method: "POST", headers: req.headers, body: rawBody,
        }));
      }
    }

    // Retain only the calculation inputs, never signatures, credentials or arbitrary payload fields.
    pendingContext = { shop: shopDomain, orderId, customerId, payload: {
      id: orderId, email, customer: customerId ? { id: customerId } : null,
      total_price: String(payload.total_price ?? "0"), subtotal_price: String(payload.subtotal_price ?? "0"),
      financial_status: financialStatus,
      discount_codes: (payload.discount_codes || []).map(d => ({ code: d.code || "", amount: d.amount || "", type: d.type || "" })),
      line_items: lineItems.map(l => ({ product_id: l.product_id ?? null, price: l.price || "0",
        quantity: l.quantity ?? 1, total_discount: l.total_discount || "0", pre_tax_price: l.pre_tax_price || "0" })),
    } };
    const settings = await getPointSettings(db, shopDomain);
    const pointRate =
      typeof settings?.pointRate === "number" && Number.isFinite(settings.pointRate)
        ? settings.pointRate
        : 0.03;

    const includeShipping = Boolean(settings?.includeShipping);
    const excludedTags = Array.isArray(settings?.excludedTags)
      ? settings.excludedTags.map(normalizeTag).filter(Boolean)
      : [];

    let calculationBase =
      includeShipping || !Number.isFinite(subtotalPrice) || subtotalPrice <= 0
        ? totalPrice
        : subtotalPrice;
    let excludedLineItemsSubtotal = 0;
    let eligibleLineItemsSubtotal: number | null = null;
    let excludedProductIds: string[] = [];
    let exclusionEvidenceComplete = true;

    if (excludedTags.length > 0 && lineItems.length > 0) {
      const productIds = lineItems
        .map((lineItem) => String(lineItem.product_id ?? "").trim())
        .filter(Boolean);

      const productTagsById = await fetchProductTagsByIds(productIds, shopDomain);
      exclusionEvidenceComplete = productIds.every(id => productTagsById.has(id));

      let eligibleSubtotal = 0;
      let excludedSubtotal = 0;
      const excludedProductIdSet = new Set<string>();

      for (const lineItem of lineItems) {
        const productId = String(lineItem.product_id ?? "").trim();
        const lineItemSubtotal = calculateLineItemSubtotal(lineItem);
        const productTags = productTagsById.get(productId) || [];
        const isExcluded = productTags.some((tag) => excludedTags.includes(tag));

        if (isExcluded) {
          excludedSubtotal += lineItemSubtotal;

          if (productId) {
            excludedProductIdSet.add(productId);
          }
        } else {
          eligibleSubtotal += lineItemSubtotal;
        }
      }

      const shippingAmount =
        includeShipping &&
        Number.isFinite(totalPrice) &&
        Number.isFinite(subtotalPrice) &&
        totalPrice > subtotalPrice &&
        eligibleSubtotal > 0
          ? totalPrice - subtotalPrice
          : 0;

      eligibleLineItemsSubtotal = eligibleSubtotal;
      excludedLineItemsSubtotal = excludedSubtotal;
      excludedProductIds = Array.from(excludedProductIdSet);
      calculationBase = eligibleSubtotal + shippingAmount;
    }

    const originalCalculationBase = calculationBase;
    pendingContext.calculationContext = { originalCalculationBase, pointRate };
    const result = await db.runTransaction(async (transaction) => {
      await assertPointUpdatesActive(transaction, db);
      const pendingRef = db.collection("point_logs").doc(`pending_purchase_${shopDomain}_${orderId}`);
      const pendingSnap = await transaction.get(pendingRef);
      if (pendingSnap.data()?.redactedAt) throw new Error("PENDING_REDACTED");
      const resolvePending = () => {
        if (pendingSnap.exists) transaction.update(pendingRef, {
          status: "resolved", resolvedAt: new Date().toISOString(),
        });
      };
      const customers = db.collection("customers");
      let customerRef = customerId ? customers.doc(customerId) : null;
      let customerSnap = customerRef ? await transaction.get(customerRef) : null;

      // Preserve legacy document IDs only when the authenticated shop and numeric ID agree.
      // Never fall back to email for an order with a Shopify customer ID.
      if (!customerSnap?.exists) {
        const query = customerId
          ? customers.where("customerId", "==", Number(customerId))
          : customers.where("email", "==", email);
        const matches = await transaction.get(query);
        const stringMatches = customerId
          ? await transaction.get(customers.where("customerId", "==", customerId)) : null;
        const allMatches = [...matches.docs, ...(stringMatches?.docs || [])];
        const owned = allMatches.filter((doc) => doc.data().shop === shopDomain);
        if (owned.length > 1 || (customerId && allMatches.some((doc) => doc.data().shop !== shopDomain))) {
          throw new Error("CUSTOMER_OWNERSHIP_CONFLICT");
        }
        if (owned.length === 1) {
          customerSnap = owned[0];
          customerRef = owned[0].ref;
        }
      }
      if (!customerRef) throw new Error("CUSTOMER_NOT_FOUND");
      const customerData = customerSnap?.exists ? customerSnap.data() || {} : {};
      if (customerSnap?.exists && customerData.shop !== shopDomain) {
        throw new Error("CUSTOMER_OWNERSHIP_CONFLICT");
      }
      if (customerId && customerSnap?.exists &&
          ((customerData.customerId != null && String(customerData.customerId) !== customerId) ||
           (customerData.shopifyCustomerGid != null && customerData.shopifyCustomerGid !== `gid://shopify/Customer/${customerId}`))) {
        throw new Error("CUSTOMER_IDENTITY_CONFLICT");
      }
      const pointLogRef = db.collection("point_logs").doc(`purchase_${orderId}`);
      const pointLogSnap = await transaction.get(pointLogRef);
      if (pointLogSnap.exists) {
        const log = pointLogSnap.data() || {};
        if (log.shop !== shopDomain || String(log.customerDocId || log.customerId) !== customerRef.id) {
          throw new Error("ORDER_OWNERSHIP_CONFLICT");
        }
        resolvePending();
        return { success: true, skipped: true, reason: "already_granted" };
      }
      const redemptionRef = pointDiscountCode
        ? db.collection("point_redemptions").doc(pointDiscountCode) : null;
      const redemptionSnap = redemptionRef ? await transaction.get(redemptionRef) : null;
      const redemption = redemptionSnap?.data() || {};
      const pointUseRef = pointDiscountCode
        ? db.collection("point_logs").doc(`point_use_${orderId}_${pointDiscountCode}`) : null;
      const pointUseSnap = pointUseRef ? await transaction.get(pointUseRef) : null;
      let redemptionPoints = 0;
      if (redemptionSnap?.exists) {
        if (redemption.shop !== shopDomain || String(redemption.customerId) !== customerRef.id) {
          throw new Error("REDEMPTION_OWNERSHIP_CONFLICT");
        }
        if (redemption.status === "used" && String(redemption.orderId) === orderId && pointUseSnap?.exists) {
          resolvePending();
        return { success: true, skipped: true, reason: "already_granted" };
        }
        if (redemption.status !== "issued" || pointUseSnap?.exists ||
            !Number.isFinite(redemption.points) || redemption.points <= 0) {
          throw new Error("REDEMPTION_STATE_CONFLICT");
        }
        redemptionPoints = redemption.points;
      } else if (pointUseSnap?.exists) {
        throw new Error("REDEMPTION_STATE_CONFLICT");
      }
      const pointDiscountDeduction = pointDiscountAmount > 0 ? pointDiscountAmount : redemptionPoints;
      const savedCalculation = pendingSnap.data()?.calculationContext;
      if (pendingSnap.exists && (!Number.isFinite(savedCalculation?.pointRate) ||
          !Number.isFinite(savedCalculation?.originalCalculationBase))) {
        throw new Error("PENDING_CALCULATION_REVIEW_REQUIRED");
      }
      const grantBase = savedCalculation && Number.isFinite(savedCalculation.originalCalculationBase)
        ? savedCalculation.originalCalculationBase : originalCalculationBase;
      const grantRate = savedCalculation && Number.isFinite(savedCalculation.pointRate)
        ? savedCalculation.pointRate : pointRate;
      const effectiveCalculationBase = Math.max(grantBase - pointDiscountDeduction, 0);
      const addPoints = Math.floor(effectiveCalculationBase * grantRate);
      if (addPoints <= 0 && redemptionPoints <= 0) {
        if (!customerSnap?.exists) {
          const now = new Date().toISOString();
          transaction.set(customerRef, {
            id: customerId, customerId: Number(customerId),
            shopifyCustomerGid: `gid://shopify/Customer/${customerId}`,
            shop: shopDomain, email, name: "", points: 0, createdAt: now, updatedAt: now,
          });
        }
        resolvePending();
        return { success: true, skipped: true, reason: "calculated_points_zero" };
      }
      const currentPoints = customerSnap?.exists ? customerData.points : 0;
      if (typeof currentPoints !== "number" || !Number.isFinite(currentPoints)) {
        throw new Error("CUSTOMER_BALANCE_INVALID");
      }
      const now = new Date().toISOString();
      const nextPoints = currentPoints + addPoints - redemptionPoints;
      if (!Number.isSafeInteger(nextPoints) || nextPoints < 0) throw new Error("POINT_USE_BALANCE_CONFLICT");
      if (customerSnap?.exists) {
        transaction.update(customerRef, { points: nextPoints, updatedAt: now });
      } else {
        transaction.set(customerRef, {
          id: customerId, customerId: Number(customerId),
          shopifyCustomerGid: `gid://shopify/Customer/${customerId}`,
          shop: shopDomain, email, name: "", points: nextPoints, createdAt: now, updatedAt: now,
        });
      }
      if (addPoints > 0 || redemptionPoints > 0) {
        transaction.set(pointLogRef, {
          customerDocId: customerRef.id, customerId: customerId || null,
          shop: shopDomain, type: "add", points: addPoints, orderId, reason: "purchase", email,
          totalPrice, subtotalPrice, calculationBase: effectiveCalculationBase, originalCalculationBase: grantBase,
          pointDiscountAmount, pointDiscountDeduction, includeShipping, pointRate: grantRate, excludedTags,
          excludedLineItemsSubtotal, eligibleLineItemsSubtotal, excludedProductIds, timestamp: now,
          // Immutable purchased calculator evidence; never reconstructed from later settings.
          orderAdjustment: {
            version: 1, appliedPoints: addPoints, autoAdjustedPoints: 0, manualLinks: [],
            sourceUpdatedAt: null, snapshotHash: null, revision: 0,
            purchaseConditions: {
              verified: !pendingSnap.exists && payload.currency === "JPY" && exclusionEvidenceComplete && lineItems.length > 0 &&
                lineItems.every(l => !!l.id && (excludedTags.length === 0 || !!l.product_id) && Number.isSafeInteger(calculateLineItemSubtotal(l))),
              evidenceIds: [pointLogRef.id], currency: payload.currency || "unknown", rate: grantRate,
              originalBase: effectiveCalculationBase, originalPoints: addPoints, includeShipping,
              basis: excludedTags.length ? "legacy_eligible_lines" : includeShipping ? "legacy_total" : "legacy_subtotal",
              rounding: "legacy_floor", calculatorVersion: "legacy-paid-v1", apiVersion: "2026-10",
              excludedTags, taxPolicy: "legacy_payload_total_or_subtotal",
              pointDiscountPolicy: pointDiscountDeduction === 0 ? "none" : "legacy_point_discount_review",
              lines: lineItems.map(l => ({ id: String(l.id || ""), productId: l.product_id ? String(l.product_id) : null,
                kind: l.product_id ? "product" : "unknown", eligible: !excludedProductIds.includes(String(l.product_id || "")),
                eligibilityVerified: (excludedTags.length === 0 || !!l.product_id) && exclusionEvidenceComplete,
                productLookupFailed: !exclusionEvidenceComplete, remainingNet: calculateLineItemSubtotal(l) })),
            },
          },
        });
      }
      if (redemptionRef && redemptionPoints > 0 && pointUseRef) {
        transaction.set(pointUseRef, {
          customerDocId: customerRef.id, customerId: customerRef.id, shop: shopDomain,
          type: "use", points: redemptionPoints, orderId, reason: "point_use",
          discountCode: pointDiscountCode, timestamp: now,
        });
        transaction.update(redemptionRef, { status: "used", usedAt: now, orderId });
      }
      resolvePending();
      return { success: true, added: addPoints, orderId, customerDocId: customerRef.id, customerId };
    });
    return NextResponse.json(result);
  } catch (error) {
    const code = error instanceof Error ? error.message : "WEBHOOK_FAILED";
    if (pendingContext) {
      const safeCode = ["CUSTOMER_OWNERSHIP_CONFLICT", "CUSTOMER_IDENTITY_CONFLICT", "CUSTOMER_NOT_FOUND",
        "ORDER_OWNERSHIP_CONFLICT", "REDEMPTION_OWNERSHIP_CONFLICT", "REDEMPTION_STATE_CONFLICT",
        "CUSTOMER_BALANCE_INVALID", "POINT_USE_BALANCE_CONFLICT", "PENDING_REDACTED", "POINT_UPDATES_PAUSED", "PENDING_CALCULATION_REVIEW_REQUIRED"].includes(code) ? code : "PURCHASE_PROCESSING_FAILED";
      const context = pendingContext;
      const replayPayload = { ...context.payload };
      delete replayPayload.email;
      try {
        const ref = db.collection("point_logs").doc(`pending_purchase_${context.shop}_${context.orderId}`);
        await db.runTransaction(async transaction => {
          const snap = await transaction.get(ref);
          if (!snap.exists) transaction.set(ref, {
            shop: context.shop, customerId: context.customerId || null, orderId: context.orderId,
            type: "pending", points: 0, reason: "pending_purchase", status: "pending",
            errorCode: safeCode, email: context.payload.email || null, replayPayload,
            ...(context.calculationContext ? { calculationContext: context.calculationContext } : {}), timestamp: new Date().toISOString(),
          });
        });
        console.warn("Purchase pending", { shop: context.shop, orderId: context.orderId, code: safeCode });
        if (safeCode === "POINT_UPDATES_PAUSED") {
          return NextResponse.json({ success: true, pending: true, reason: safeCode });
        }
      } catch {
        console.error("Pending purchase persistence failed", { shop: context.shop, orderId: context.orderId });
      }
    }
    if ((error as Error).message === "POINT_ALREADY_GRANTED") {
      console.log("Webhook skipped: points already granted");
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: "already_granted",
      });
    }

    console.error("Webhook processing failed");
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
