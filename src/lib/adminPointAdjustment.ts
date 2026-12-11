import { createHash } from "crypto";

export function normalizeAdjustmentReason(value: unknown): string {
  if (value !== undefined && typeof value !== "string") throw new Error("INVALID_REASON");
  const raw = value === undefined ? "" : value as string;
  if (raw.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) throw new Error("INVALID_REASON");
  const reason = raw.replace(/\r\n?/g, "\n").trim();
  if (Array.from(reason).length > 500) throw new Error("INVALID_REASON");
  return reason || "admin_edit";
}

export function adjustmentLogId(shop: string, operationId: unknown): string {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop) ||
      typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) {
    throw new Error("INVALID_OPERATION_ID");
  }
  // An encoded tuple distinguishes the two components without delimiter ambiguity.
  return "admin_adjustment_" + createHash("sha256").update(JSON.stringify([shop, operationId.toLowerCase()])).digest("hex");
}
