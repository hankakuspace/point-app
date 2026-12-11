import { assertPointUpdatesActive, checkPointUpdatesActive } from "@/lib/pointUpdateControl";
// src/app/api/use-point-form/route.ts
import { NextResponse } from "next/server";
import { db } from "@/lib/firebaseAdmin";
import { callShopifyAdminAPI } from "@/lib/shopify";
import { getPointSettings } from "@/lib/point-settings";
import { verifyPointFormToken } from "@/lib/pointFormToken";
import { verifyShopifyAppProxySignature } from "@/lib/shopifyAppProxy";

function renderHtml({
  title,
  message,
  discountCode,
  remainingPoints,
}: {
  title: string;
  message: string;
  discountCode?: string;
  remainingPoints?: number;
}) {
  return new NextResponse(
    `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body {
      margin: 0;
      background: #f6f6f7;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #202223;
    }
    main {
      max-width: 720px;
      margin: 0 auto;
      padding: 40px 16px;
    }
    .card {
      background: #fff;
      border: 1px solid #dfe3e8;
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 1px 2px rgba(0,0,0,0.06);
    }
    .code {
      margin-top: 20px;
      padding: 18px;
      background: #ecfdf3;
      border: 1px solid #bbf7d0;
      border-radius: 12px;
    }
    .code strong {
      display: block;
      font-size: 28px;
      letter-spacing: 0.04em;
      color: #14532d;
    }
    a {
      display: inline-block;
      margin-top: 24px;
      color: #008060;
      font-weight: 700;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <main>
    <section class="card">
      <p style="margin:0 0 8px;color:#6d7175;font-size:13px;">使えるポイント</p>
      <h1 style="margin:0 0 16px;font-size:24px;">${title}</h1>
      <p style="margin:0;font-size:15px;line-height:1.8;">${message}</p>

      ${
        discountCode
          ? `<div class="code">
              <p style="margin:0 0 8px;color:#166534;font-size:13px;">発行された割引コード</p>
              <strong>${discountCode}</strong>
            </div>`
          : ""
      }

      ${
        typeof remainingPoints === "number"
          ? `<p style="margin:20px 0 0;color:#6d7175;">残りポイント：${remainingPoints.toLocaleString()} pt</p>`
          : ""
      }

      <a href="/apps/apps">ポイント画面へ戻る</a>
    </section>
  </main>
</body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
      },
    }
  );
}

function renderCartDiscountRedirectHtml(discountCode: string, shop: string) {
  const shopDomain = shop || "";
  const redirectPath = `/discount/${encodeURIComponent(discountCode)}?redirect=/checkout`;
  const redirectUrl = shopDomain
    ? `https://${shopDomain}${redirectPath}`
    : redirectPath;

  return new NextResponse(
    `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>チェックアウトへ移動しています</title>
  <script>
    window.top.location.href = ${JSON.stringify(redirectUrl)};
  </script>
  <style>
    body {
      margin: 0;
      background: #f6f6f7;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #202223;
    }
    main {
      max-width: 720px;
      margin: 0 auto;
      padding: 40px 16px;
    }
    .card {
      background: #fff;
      border: 1px solid #dfe3e8;
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 1px 2px rgba(0,0,0,0.06);
    }
    a {
      color: #008060;
      font-weight: 700;
    }
  </style>
</head>
<body>
  <main>
    <section class="card">
      <p style="margin:0 0 8px;color:#6d7175;font-size:13px;">使えるポイント</p>
      <h1 style="margin:0 0 16px;font-size:24px;">割引を適用しています</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.8;">
        割引コード ${discountCode} を適用してチェックアウトへ移動しています。
      </p>
      <p style="margin:0;font-size:14px;">
        自動で移動しない場合は <a href="${redirectUrl}" target="_top">こちら</a> をクリックしてください。
      </p>
    </section>
  </main>
</body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
      },
    }
  );
}

function normalizeTag(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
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

async function areAllCartProductsExcluded({
  productIds,
  excludedTags,
  shop,
}: {
  productIds: string[];
  excludedTags: string[];
  shop?: string | null;
}) {
  const uniqueProductIds = Array.from(new Set(productIds.filter(Boolean)));

  if (uniqueProductIds.length === 0 || excludedTags.length === 0) {
    return false;
  }

  const tagsByProductId = await fetchProductTagsByIds(uniqueProductIds, shop);

  return uniqueProductIds.every((productId) => {
    const productTags = tagsByProductId.get(productId) || [];

    return productTags.some((tag) => excludedTags.includes(tag));
  });
}

async function deactivateReissuedShopifyDiscount(
  discountNodeId?: string | null,
  shop?: string | null
) {
  if (!discountNodeId) {
    return {
      shopifyDeactivated: false,
      error: "Missing discountNodeId",
    };
  }

  const mutation = `
    mutation DeactivateDiscount($id: ID!) {
      discountCodeDeactivate(id: $id) {
        codeDiscountNode {
          id
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const data = await callShopifyAdminAPI(
    mutation,
    {
      id: discountNodeId,
    },
    shop || undefined
  );

  const userErrors = data?.discountCodeDeactivate?.userErrors || [];

  if (userErrors.length > 0) {
    return {
      shopifyDeactivated: false,
      error: userErrors.map((error: any) => error.message).join(" / "),
    };
  }

  return {
    shopifyDeactivated: true,
    error: null,
  };
}

export async function POST(req: Request) {
  try {
    const url = new URL(req.url);

    if (!verifyShopifyAppProxySignature(url)) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: "不正なリクエストです。カート画面からもう一度お試しください。",
      });
    }

    const shop = url.searchParams.get("shop") || "";
    const loggedInCustomerId = url.searchParams.get("logged_in_customer_id") || "";

    const formData = await req.formData();
    const returnMode = String(formData.get("returnMode") || "").trim();

    const customerId = loggedInCustomerId;

    const usePoints = Number(formData.get("usePoints"));
    const cartProductIdsRaw = String(formData.get("cartProductIds") || "").trim();
    const pointFormExpiresAt = String(formData.get("pointFormExpiresAt") || "").trim();
    const pointFormToken = String(formData.get("pointFormToken") || "").trim();

    const cartProductIds = cartProductIdsRaw
      .split(",")
      .map((productId) => productId.trim())
      .filter(Boolean);

    if (
      !verifyPointFormToken({
        shop,
        customerId,
        cartProductIds: cartProductIdsRaw,
        expiresAt: pointFormExpiresAt,
        token: pointFormToken,
      })
    ) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: "不正なリクエストです。カート画面からもう一度お試しください。",
      });
    }

    if (!customerId) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: "ログイン中の顧客IDを取得できませんでした。",
      });
    }

    if (!Number.isFinite(usePoints) || usePoints <= 0) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: "利用ポイント数を正しく入力してください。",
      });
    }

    const settings = await getPointSettings(db, shop);

    const minUsePoints =
      typeof settings?.minUsePoints === "number" && Number.isFinite(settings.minUsePoints)
        ? settings.minUsePoints
        : 100;

    const maxUsePoints =
      typeof settings?.maxUsePoints === "number" && Number.isFinite(settings.maxUsePoints)
        ? settings.maxUsePoints
        : 1000;

    const excludedTags = Array.isArray(settings?.excludedTags)
      ? settings.excludedTags.map(normalizeTag).filter(Boolean)
      : [];

    const allCartProductsExcluded = await areAllCartProductsExcluded({
      productIds: cartProductIds,
      excludedTags,
      shop,
    });

    if (allCartProductsExcluded) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: "この商品はポイント利用対象外です。ポイントを使わずにチェックアウトへお進みください。",
      });
    }

    if (usePoints < minUsePoints) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: `最低利用ポイントは ${minUsePoints.toLocaleString()} pt です。`,
      });
    }

    if (usePoints > maxUsePoints) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: `最大利用ポイントは ${maxUsePoints.toLocaleString()} pt です。`,
      });
    }

    const customerRef = db.collection("customers").doc(customerId);
    const customerSnap = await customerRef.get();

    if (!customerSnap.exists) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: "ポイントMANに顧客情報が登録されていません。",
      });
    }

    const customer = customerSnap.data() || {};
    const currentPoints =
      typeof customer.points === "number" && Number.isFinite(customer.points)
        ? customer.points
        : 0;

    const email = typeof customer.email === "string" ? customer.email : "";

    if (currentPoints < usePoints) {
      return renderHtml({
        title: "ポイントを利用できません",
        message: "保有ポイントを超えて利用することはできません。",
      });
    }

    await checkPointUpdatesActive(db);
    const nowBeforeIssue = new Date().toISOString();

    const issuedSnapshot = await db
      .collection("point_redemptions")
      .where("customerId", "==", customerId)
      .where("status", "==", "issued")
      .get();

    if (!issuedSnapshot.empty) {
      const expirationUpdates: Array<{ ref: FirebaseFirestore.DocumentReference; data: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>; updateTime: FirebaseFirestore.Timestamp }> = [];

      for (const doc of issuedSnapshot.docs) {
        const redemption = doc.data();
        const discountNodeId =
          typeof redemption.discountNodeId === "string"
            ? redemption.discountNodeId
            : null;
        const redemptionShop =
          typeof redemption.shop === "string"
            ? redemption.shop
            : shop || null;

        let shopifyDeactivated = false;
        let expireError: string | null = null;

        try {
          const deactivateResult =
            await deactivateReissuedShopifyDiscount(
              discountNodeId,
              redemptionShop
            );

          shopifyDeactivated = deactivateResult.shopifyDeactivated;
          expireError = deactivateResult.error || null;
        } catch (error) {
          shopifyDeactivated = false;
          expireError = (error as Error).message;
        }

        expirationUpdates.push({ ref: doc.ref, updateTime: doc.updateTime, data: {
          status: "expired",
          expiredAt: nowBeforeIssue,
          updatedAt: nowBeforeIssue,
          expireReason: "reissued",
          shopifyDeactivated,
          expireError,
        } });
      }

      await db.runTransaction(async (transaction) => {
        await assertPointUpdatesActive(transaction, db);
        for (const item of expirationUpdates) {
          const current = await transaction.get(item.ref);
          if (!current.updateTime?.isEqual(item.updateTime)) throw new Error("REDEMPTION_STATE_CONFLICT");
        }
        for (const item of expirationUpdates) transaction.update(item.ref, item.data);
      });
    }

    const discountAmount = usePoints;
    const discountCodeValue = `POINT-${Math.floor(Math.random() * 100000)}`;

    const mutation = `
      mutation discountCodeBasicCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
        discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
          codeDiscountNode {
            id
            codeDiscount {
              ... on DiscountCodeBasic {
                title
                codes(first: 1) {
                  edges {
                    node {
                      code
                    }
                  }
                }
              }
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const variables = {
      basicCodeDiscount: {
        title: `POINT-${email || customerId}-${Date.now()}`,
        startsAt: new Date().toISOString(),
        endsAt: null,
        code: discountCodeValue,
        customerSelection: { all: true },
        customerGets: {
          value: {
            discountAmount: {
              amount: discountAmount,
              appliesOnEachItem: false,
            },
          },
          items: {
            all: true,
          },
        },
        combinesWith: {
          orderDiscounts: false,
          productDiscounts: false,
          shippingDiscounts: false,
        },
      },
    };

    await checkPointUpdatesActive(db);
    const response = await callShopifyAdminAPI(mutation, variables, shop || undefined);
    const discountResult = response?.discountCodeBasicCreate;
    const userErrors = discountResult?.userErrors || [];

    if (userErrors.length > 0) {
      return renderHtml({
        title: "割引コードを発行できません",
        message: userErrors.map((error: any) => error.message).join(" / "),
      });
    }

    const discountNodeId = discountResult?.codeDiscountNode?.id;
    const discountCode =
      discountResult?.codeDiscountNode?.codeDiscount?.codes?.edges?.[0]?.node?.code;

    if (!discountCode) {
      return renderHtml({
        title: "割引コードを発行できません",
        message: "Shopifyから割引コードが返りませんでした。",
      });
    }

    const remainingPoints = currentPoints;

    await db.runTransaction(async (transaction) => {
    await assertPointUpdatesActive(transaction, db);
    transaction.set(db.collection("point_redemptions").doc(discountCode), {
      customerId,
      email,
      discountCode,
      discountNodeId: discountNodeId || null,
      points: usePoints,
      status: "issued",
      source: returnMode === "cart" ? "cart" : "app_proxy",
      shop: shop || null,
      createdAt: new Date().toISOString(),
      usedAt: null,
      orderId: null,
    });
    });

    if (returnMode === "cart") {
      return renderCartDiscountRedirectHtml(discountCode, shop);
    }

    return renderHtml({
      title: "割引コードを発行しました",
      message: `${usePoints.toLocaleString()} pt を利用しました。チェックアウト画面で以下の割引コードを入力してください。`,
      discountCode,
      remainingPoints,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "POINT_UPDATES_PAUSED") return renderHtml({ title: "ポイント利用を一時停止しています", message: "時間をおいてもう一度お試しください。" });
    console.error("use-point-form error:", error);

    return renderHtml({
      title: "ポイント利用エラー",
      message: (error as Error).message,
    });
  }
}
