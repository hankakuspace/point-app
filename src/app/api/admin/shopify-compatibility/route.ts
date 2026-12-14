import { db } from "@/lib/firebaseAdmin";
import { getManagedShopifyAccessToken, isManagedTokenShop } from "@/lib/shopify";
import { requireShopifySessionToken } from "@/lib/shopifySessionToken";
import { FORMAL_CLIENT_ID, parseAuditInput, runShopifyReadOnlyAudit } from "@/lib/shopifyReadOnlyAudit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (body: unknown, status: number) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
export async function POST(req: Request) {
  if (process.env.SHOPIFY_API_KEY !== FORMAL_CLIENT_ID) return reply({ ok: false, error: "FORMAL_APP_REQUIRED" }, 403);
  // Authenticate before reading client input or touching Firestore/Shopify.
  const session = await requireShopifySessionToken(req);
  if (!session.ok) return reply({ ok: false, error: "SESSION_REQUIRED" }, session.response.status);
  if (typeof session.payload.sub !== "string" || !/^[1-9][0-9]*$/.test(session.payload.sub)) return reply({ ok: false, error: "ADMIN_SESSION_REQUIRED" }, 403);
  if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json") || new URL(req.url).search) return reply({ ok: false, error: "INVALID_INPUT" }, 400);
  let input;
  try {
    const reader = req.body?.getReader(); if (!reader) throw Error();
    let size = 0, text = ""; const decoder = new TextDecoder();
    try { for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > 2048) throw Error(); text += decoder.decode(value, { stream: true }); } text += decoder.decode(); }
    finally { await reader.cancel(); }
    input = parseAuditInput(JSON.parse(text));
  } catch { return reply({ ok: false, error: "INVALID_INPUT" }, 400); }
  if (input.shop !== session.shop || !isManagedTokenShop(session.shop)) return reply({ ok: false, error: "STORE_REJECTED" }, 403);
  try {
    const rows = await db.collection("shops").where("__name__", "==", session.shop)
      .select("tokenClassification.clientId", "tokenClassification.shop", "uninstalledAt", "redactedAt", "authState").get();
    const shop = rows.docs[0]?.data();
    if (!shop || shop.tokenClassification?.clientId !== FORMAL_CLIENT_ID || shop.tokenClassification?.shop !== session.shop || shop.uninstalledAt || shop.redactedAt || shop.authState !== "active") return reply({ ok: false, error: "STORE_REJECTED" }, 403);
    const result = await runShopifyReadOnlyAudit(input, { db, getAccessToken: getManagedShopifyAccessToken, fetch });
    return reply(result, result.ok ? 200 : 502);
  } catch { return reply({ ok: false, error: "AUDIT_UNAVAILABLE" }, 503); }
}
