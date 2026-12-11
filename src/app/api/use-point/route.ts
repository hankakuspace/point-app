import { assertPointUpdatesActive, checkPointUpdatesActive } from "@/lib/pointUpdateControl";
// src/app/api/use-point/route.ts
import { NextResponse } from "next/server";
import { db } from "@/lib/firebaseAdmin";
import { callShopifyAdminAPI } from "@/lib/shopify";
import { getPointSettings } from "@/lib/point-settings";
import { requireShopifySessionToken } from "@/lib/shopifySessionToken";

export async function POST(req: Request) {
  try {
    const { email, usePoints, shop } = await req.json();

    if (!shop) {
      return NextResponse.json({
        success: false,
        message: "Missing shop",
      });
    }

    const session = await requireShopifySessionToken(req, shop);

    if (!session.ok) {
      return session.response;
    }

    await checkPointUpdatesActive(db);

    if (!email || !usePoints || usePoints <= 0) {
      return NextResponse.json({ success: false, message: "Invalid input" });
    }

    const settings = await getPointSettings(shop);

    const minUsePoints =
      typeof settings?.minUsePoints === "number" && Number.isFinite(settings.minUsePoints)
        ? settings.minUsePoints
        : 100;

    const maxUsePoints =
      typeof settings?.maxUsePoints === "number" && Number.isFinite(settings.maxUsePoints)
        ? settings.maxUsePoints
        : 1000;

    if (usePoints < minUsePoints) {
      return NextResponse.json({
        success: false,
        message: `Minimum use points is ${minUsePoints}`,
      });
    }

    if (usePoints > maxUsePoints) {
      return NextResponse.json({
        success: false,
        message: `Maximum use points is ${maxUsePoints}`,
      });
    }

    // Firestoreからショップ一致の顧客を検索
    const customersRef = db.collection("customers");
    const snapshot = await customersRef
      .where("email", "==", email)
      .where("shop", "==", shop)
      .limit(1)
      .get();

    if (snapshot.empty) {
      return NextResponse.json({ success: false, message: "Customer not found" });
    }

    const customerDoc = snapshot.docs[0];
    const customerData = customerDoc.data();

    if ((customerData.points || 0) < usePoints) {
      return NextResponse.json({ success: false, message: "Not enough points" });
    }

    // 割引額を算出（1ポイント=1円）
    const discountAmount = usePoints;

    // Shopify Admin APIで割引コードを発行
    const mutation = `
      mutation discountCodeBasicCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
        discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
          codeDiscountNode {
            id
            codeDiscount {
              ... on DiscountCodeBasic {
                title
                codes(first: 1) { edges { node { code } } }
              }
            }
          }
          userErrors { field message }
        }
      }
    `;

    const variables = {
      basicCodeDiscount: {
        title: `POINT-${email}-${Date.now()}`,
        startsAt: new Date().toISOString(),
        endsAt: null,
        code: `POINT-${Math.floor(Math.random() * 100000)}`,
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

    const response = await callShopifyAdminAPI(mutation, variables, shop);
    const discountResult = response?.discountCodeBasicCreate;
    const userErrors = discountResult?.userErrors || [];

    if (userErrors.length > 0) {
      return NextResponse.json({
        success: false,
        message: "Discount code creation failed",
        userErrors,
      });
    }

    const discountCode =
      discountResult?.codeDiscountNode?.codeDiscount?.codes?.edges?.[0]?.node?.code;

    if (!discountCode) {
      return NextResponse.json({
        success: false,
        message: "Failed to generate discount code",
        response,
      });
    }

    // External discount creation is deliberately outside the retried transaction.
    await db.runTransaction(async (transaction) => {
      await assertPointUpdatesActive(transaction, db);
      const latest = await transaction.get(customerDoc.ref);
      const data = latest.data() || {};
      if (!latest.exists || data.shop !== session.shop ||
          typeof data.points !== "number" || !Number.isFinite(data.points) || data.points < usePoints) {
        throw new Error("POINT_USE_BALANCE_CONFLICT");
      }
      transaction.update(customerDoc.ref, {
        points: data.points - usePoints, updatedAt: new Date().toISOString(),
      });
      transaction.set(db.collection("point_logs").doc(), {
        shop: session.shop, customerId: customerDoc.id, type: "use", points: usePoints,
        reason: "point_use", timestamp: new Date().toISOString(),
      });
    });

    return NextResponse.json({
      success: true,
      discountCode,
      used: usePoints,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "POINT_UPDATES_PAUSED") {
      return NextResponse.json({ success: false, error: "POINT_UPDATES_PAUSED" }, { status: 503 });
    }
    console.error("use-point error:", error);
    return NextResponse.json({ success: false, error: (error as Error).message });
  }
}
