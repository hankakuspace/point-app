import { setTimeout as retryDelay } from "node:timers/promises";
import type { Transaction } from "firebase-admin/firestore";
import { assertPointUpdatesActive } from "@/lib/pointUpdateControl";
// src/app/api/points/csv-bulk-add/route.ts
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/firebaseAdmin";
import { requireShopifySessionToken } from "@/lib/shopifySessionToken";

export const runtime = "nodejs";

type CsvRow = {
  customerId: string;
  email: string;
  points: number;
  reason: string;
  lineNumber: number;
};

function parseCsvLine(line: string) {
  const values: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const nextChar = line[index + 1];

    if (char === '"' && inQuotes && nextChar === '"') {
      current += '"';
      index += 1;
      continue;
    }

    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }

    if (char === "," && !inQuotes) {
      values.push(current.trim());
      current = "";
      continue;
    }

    current += char;
  }

  values.push(current.trim());

  return values;
}

function parseCsv(text: string) {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return {
      rows: [] as CsvRow[],
      errors: ["CSVにデータ行がありません。"],
    };
  }

  const headers = parseCsvLine(lines[0]).map((header) =>
    header.trim().toLowerCase()
  );

  const customerIdIndex = headers.indexOf("customerid");
  const emailIndex = headers.indexOf("email");
  const pointsIndex = headers.indexOf("points");
  const reasonIndex = headers.indexOf("reason");

  const errors: string[] = [];

  if (customerIdIndex === -1 && emailIndex === -1) {
    errors.push("customerId または email の列が必要です。");
  }

  if (pointsIndex === -1) {
    errors.push("points の列が必要です。");
  }

  if (errors.length > 0) {
    return {
      rows: [] as CsvRow[],
      errors,
    };
  }

  const rows: CsvRow[] = [];

  lines.slice(1).forEach((line, lineOffset) => {
    const lineNumber = lineOffset + 2;
    const values = parseCsvLine(line);

    const customerId =
      customerIdIndex >= 0 ? String(values[customerIdIndex] || "").trim() : "";
    const email =
      emailIndex >= 0
        ? String(values[emailIndex] || "")
            .trim()
            .toLowerCase()
        : "";
    const points = Number(values[pointsIndex]);
    const reason =
      reasonIndex >= 0 ? String(values[reasonIndex] || "").trim() : "";

    if (!customerId && !email) {
      errors.push(`${lineNumber}行目: customerId または email が必要です。`);
      return;
    }

    if (!Number.isFinite(points) || points <= 0) {
      errors.push(`${lineNumber}行目: points は正の数で指定してください。`);
      return;
    }

    rows.push({
      customerId,
      email,
      points,
      reason,
      lineNumber,
    });
  });

  return {
    rows,
    errors,
  };
}

async function findCustomer(row: CsvRow, shop: string) {
  if (row.customerId) {
    const snap = await db.collection("customers").doc(row.customerId).get();

    if (!snap.exists) {
      return null;
    }

    return {
      id: snap.id,
      data: snap.data() || {},
      ref: snap.ref,
    };
  }

  const emailSnap = await db
    .collection("customers")
    .where("shop", "==", shop)
    .where("email", "==", row.email)
    .limit(1)
    .get();

  if (emailSnap.empty) {
    return null;
  }

  const doc = emailSnap.docs[0];

  return {
    id: doc.id,
    data: doc.data() || {},
    ref: doc.ref,
  };
}

function duplicatePointLogQuery(params: {
  shop: string;
  customerId: string;
  reason: string;
}) {
  return db
    .collection("point_logs")
    .where("shop", "==", params.shop)
    .where("customerId", "==", params.customerId)
    .where("type", "==", "add")
    .where("reason", "==", params.reason);
}

// Only restart the exact closed-transaction failure; other SDK errors retain their behavior.
async function runCsvRowTransaction<T>(update: (transaction: Transaction) => Promise<T>): Promise<T> {
  let callbackAttempts = 0;
  // Share the SDK's normal five-attempt budget across at most three transaction runs.
  // This prevents nested application/SDK retries from multiplying into fifteen attempts.
  const callbackBudget = 5;
  for (let run = 0; run < 3; run += 1) {
    try {
      return await db.runTransaction(async (transaction) => {
        if (callbackAttempts >= callbackBudget) throw new Error("CSV_TRANSACTION_RETRY_BUDGET_EXHAUSTED");
        callbackAttempts += 1;
        return update(transaction);
      }, { maxAttempts: callbackBudget - callbackAttempts });
    } catch (error) {
      const failure = error as { code?: unknown; message?: unknown } | null;
      const closed = failure?.code === 3 && typeof failure.message === "string" &&
        /^(?:3 INVALID_ARGUMENT: )?Transaction is invalid or closed\.$/.test(failure.message);
      if (!closed || run === 2 || callbackAttempts >= callbackBudget) throw error;
      await retryDelay(50 * (run + 1));
    }
  }
  throw new Error("CSV_TRANSACTION_RETRY_BUDGET_EXHAUSTED");
}

export async function POST(req: NextRequest) {
  try {
    const requestedShop = req.nextUrl.searchParams.get("shop") || "";
    const session = await requireShopifySessionToken(req, requestedShop);

    if (!session.ok) {
      return session.response;
    }

    const shop = session.shop;

    if (!shop) {
      return NextResponse.json(
        { success: false, error: "Missing shop" },
        { status: 400 }
      );
    }

    const formData = await req.formData();
    const csvFile = formData.get("csv");
    const defaultReason = String(
      formData.get("reason") || "csv_import"
    ).trim();

    if (!csvFile || typeof (csvFile as { text?: unknown }).text !== "function") {
      return NextResponse.json(
        { success: false, error: "CSVファイルを選択してください。" },
        { status: 400 }
      );
    }

    const csvText = await (csvFile as { text: () => Promise<string> }).text();
    const { rows, errors } = parseCsv(csvText);

    if (errors.length > 0) {
      return NextResponse.json(
        {
          success: false,
          error: "CSVの内容にエラーがあります。",
          errors,
        },
        { status: 400 }
      );
    }

    let successCount = 0;
    const failedRows: Array<{
      lineNumber: number;
      customerId: string;
      email: string;
      reason: string;
    }> = [];

    for (const row of rows) {
      const foundCustomer = await findCustomer(row, shop);

      if (!foundCustomer) {
        failedRows.push({
          lineNumber: row.lineNumber,
          customerId: row.customerId,
          email: row.email,
          reason: "顧客が見つかりません。",
        });
        continue;
      }

      const customerShop =
        typeof foundCustomer.data.shop === "string"
          ? foundCustomer.data.shop.trim().toLowerCase()
          : "";

      if (customerShop !== shop) {
        failedRows.push({
          lineNumber: row.lineNumber,
          customerId: row.customerId || foundCustomer.id,
          email: row.email,
          reason: "対象ストアの顧客ではありません。",
        });
        continue;
      }

      const reason = row.reason || defaultReason || "csv_import";

      const outcome = await runCsvRowTransaction(async (transaction) => {
        const latestCustomerSnap = await transaction.get(foundCustomer.ref);
        const latestCustomerData = latestCustomerSnap.data() || {};
        const latestShop = typeof latestCustomerData.shop === "string"
          ? latestCustomerData.shop.trim().toLowerCase()
          : "";
        if (!latestCustomerSnap.exists || latestShop !== shop) {
          return "ownership" as const;
        }

        const duplicateSnap = await transaction.get(duplicatePointLogQuery({
          shop,
          customerId: foundCustomer.id,
          reason,
        }));
        // Free-text administrative receipts are not CSV markers; legacy behavior is retained.
        if (duplicateSnap.docs.some((doc) => doc.data().reasonCode !== "admin_edit")) {
          return "duplicate" as const;
        }
        await assertPointUpdatesActive(transaction, db);

        const currentPoints =
          typeof latestCustomerData.points === "number" &&
          Number.isFinite(latestCustomerData.points)
            ? latestCustomerData.points
            : 0;

        transaction.update(foundCustomer.ref, {
          points: currentPoints + row.points,
        });

        transaction.set(db.collection("point_logs").doc(), {
          customerId: foundCustomer.id,
          shop,
          type: "add",
          points: row.points,
          orderId: null,
          reason,
          timestamp: new Date().toISOString(),
        });
        return "applied" as const;
      });

      // Count only the committed outcome, never a transaction callback attempt.
      if (outcome !== "applied") {
        failedRows.push({
          lineNumber: row.lineNumber,
          customerId: row.customerId || foundCustomer.id,
          email: row.email,
          reason: outcome === "duplicate"
            ? "重複付与防止: 同じ付与理由の履歴がすでに存在します。"
            : "対象ストアの顧客ではありません。",
        });
        continue;
      }
      successCount += 1;
    }

    return NextResponse.json({
      success: true,
      totalRows: rows.length,
      successCount,
      failedCount: failedRows.length,
      failedRows,
    });
  } catch (error: any) {
    if (error instanceof Error && error.message === "POINT_UPDATES_PAUSED") {
      return NextResponse.json({ success: false, error: "POINT_UPDATES_PAUSED" }, { status: 503 });
    }
    console.error("Error in POST /api/points/csv-bulk-add:", error);

    return NextResponse.json(
      {
        success: false,
        error: error?.message || "Internal Server Error",
      },
      { status: 500 }
    );
  }
}
