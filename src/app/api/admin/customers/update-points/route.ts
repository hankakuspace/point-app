import { assertPointUpdatesActive } from "@/lib/pointUpdateControl";
import { adjustmentLogId, normalizeAdjustmentReason } from "@/lib/adminPointAdjustment";
import { NextResponse } from "next/server";
import { db } from "@/lib/firebaseAdmin";
import { requireShopifySessionToken } from "@/lib/shopifySessionToken";

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const requestedShop = typeof body?.shop === "string" ? body.shop.trim() : "";
    const session = await requireShopifySessionToken(req, requestedShop);
    if (!session.ok) return session.response;
    const shop = session.shop;
    const { customerId, amount, operationId } = body || {};
    if (typeof customerId !== "string" || !customerId || customerId.length > 512 ||
        customerId.includes("/") || customerId === "." || customerId === ".." ||
        typeof amount !== "number" || !Number.isFinite(amount) || Math.abs(amount) > Number.MAX_SAFE_INTEGER) {
      return NextResponse.json({ success: false, error: "Invalid request" }, { status: 400 });
    }
    const reason = normalizeAdjustmentReason(body.reason);
    const logRef = db.collection("point_logs").doc(adjustmentLogId(shop, operationId));
    const customerRef = db.collection("customers").doc(customerId);
    const type = amount > 0 ? "add" : "use";
    const result = await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(customerRef);
      const previous = await transaction.get(logRef);
      if (!snapshot.exists) return { error: "Customer not found", status: 404 };
      const customer = snapshot.data();
      const customerShop = typeof customer?.shop === "string" ? customer.shop.trim().toLowerCase() : "";
      if (customerShop !== shop) return { error: "Customer shop mismatch", status: 403 };
      if (previous.exists) {
        const saved = previous.data();
        if (saved?.shop !== shop || saved.customerId !== customerId || saved.reasonCode !== "admin_edit" ||
            saved.type !== type || saved.points !== Math.abs(amount) || saved.reason !== reason ||
            typeof saved.balanceAfter !== "number" || !Number.isFinite(saved.balanceAfter)) {
          return { error: "OPERATION_CONFLICT", status: 409 };
        }
        // A receipt is historical: never substitute the customer's current balance.
        return { points: saved.balanceAfter, balanceAfter: saved.balanceAfter, replayed: true };
      }
      await assertPointUpdatesActive(transaction, db);
      const currentPoints = customer?.points ?? 0;
      if (typeof currentPoints !== "number" || !Number.isFinite(currentPoints) ||
          !Number.isFinite(currentPoints + amount) || Math.abs(currentPoints + amount) > Number.MAX_SAFE_INTEGER) {
        return { error: "CUSTOMER_BALANCE_INVALID", status: 409 };
      }
      const balanceAfter = currentPoints + amount;
      transaction.update(customerRef, { points: balanceAfter });
      transaction.set(logRef, {
        customerId, shop, type, points: Math.abs(amount), reason,
        reasonCode: "admin_edit", balanceAfter, timestamp: new Date().toISOString(),
      });
      return { points: balanceAfter, balanceAfter, replayed: false };
    });
    if ("error" in result) return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "POINT_UPDATES_PAUSED") return NextResponse.json({ success: false, error: code }, { status: 503 });
    if (code === "INVALID_REASON" || code === "INVALID_OPERATION_ID" || error instanceof SyntaxError) {
      return NextResponse.json({ success: false, error: code || "Invalid request" }, { status: 400 });
    }
    console.error("Customer points update failed");
    return NextResponse.json({ success: false, error: "Internal Server Error" }, { status: 500 });
  }
}
