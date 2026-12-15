"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { AuditResult } from "@/lib/shopifyReadOnlyAudit";

export default function ShopifyAuthCheck() {
  const params = useSearchParams();
  const shop = params.get("shop") || "";
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [audit, setAudit] = useState<AuditResult | null>(null);
  const [orderId, setOrderId] = useState("");
  const [manualOperationId, setManualOperationId] = useState("");
  const [manualConfirmed, setManualConfirmed] = useState(false);
  const [referenceRate, setReferenceRate] = useState("");
  const validShop = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop);

  async function checkConnection() {
    if (busy.current || !validShop) return;
    busy.current = true;
    setPending(true);
    setMessage("");
    try {
      // The existing same-origin fetch wrapper supplies App Bridge authentication.
      // Never retrieve, persist or display credentials in this component.
      const response = await fetch(`/api/check-scopes?shop=${encodeURIComponent(shop)}`, {
        method: "GET", cache: "no-store", redirect: "error",
      });
      const data = await response.json();
      setMessage(response.ok && data.ok === true && data.shop === shop
        ? "Shopifyとの接続を確認しました。"
        : "接続を確認できませんでした。認証状態を確認してください。");
    } catch {
      setMessage("接続確認の結果を取得できませんでした。自動再送は行っていません。");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function auditReadOnly(mode: "order" | "webhooks") {
    if (busy.current || !validShop) return;
    if (mode === "order" && (!/^[1-9][0-9]{0,19}$/.test(orderId) || (manualOperationId && !manualConfirmed))) return;
    busy.current = true; setPending(true); setAudit(null); setMessage("");
    try {
      const input = mode === "webhooks" ? { shop, mode } : {
        shop, mode, orderId,
        ...(manualOperationId ? { manualOperationId, manualOrderReferenceConfirmed: true } : {}),
        ...(referenceRate ? { referenceRate: Number(referenceRate) } : {}),
      };
      const response = await fetch("/api/admin/shopify-compatibility", {
        method: "POST", cache: "no-store", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
      });
      const result = await response.json();
      if (result.requestedVersion === "2026-10" && Array.isArray(result.effectiveVersions) && result.effectiveVersions.every((v: string) => /^\d{4}-\d{2}$/.test(v)) && Array.isArray(result.responses)) setAudit(result);
      if (!response.ok || result.ok !== true) setMessage("読み取り監査を完了できませんでした。IP制限・権限・実効APIバージョン等の確認が必要です。");
    } catch { setMessage("監査結果を取得できませんでした。自動再送は行っていません。"); }
    finally { busy.current = false; setPending(false); }
  }

  return (
    <section aria-labelledby="shopify-auth-check-title" style={{ background: "#fff", border: "1px solid #dfe3e8", borderRadius: "16px", padding: "24px" }}>
      <h2 id="shopify-auth-check-title">Shopify接続確認</h2>
      <p>現在のストアとの接続を確認します。必要な場合は既存の認証情報を更新します。ポイントや顧客データは変更しません。</p>
      <button type="button" onClick={checkConnection} disabled={pending || !validShop} aria-busy={pending}>
        {pending ? "確認中…" : "接続を確認"}
      </button>
      {!validShop && <p>Shopify管理画面からPoint MANを開いてください。</p>}
      <p role="status" aria-live="polite">{message}</p>
      <h3>固定読み取り監査（API 2026-10）</h3>
      <p>注文・購読の互換性だけを確認します。ポイント更新、履歴の関連付け、Webhook変更は行いません。</p>
      <label>注文ID <input disabled={pending} value={orderId} onChange={event => { setOrderId(event.target.value); setAudit(null); }} inputMode="numeric" autoComplete="off" /></label>
      <label>照合済み補正操作ID（任意） <input disabled={pending} value={manualOperationId} onChange={event => { setManualOperationId(event.target.value); setManualConfirmed(false); setAudit(null); }} autoComplete="off" /></label>
      <label><input disabled={pending} type="checkbox" checked={manualConfirmed} onChange={event => { setManualConfirmed(event.target.checked); setAudit(null); }} />操作IDと注文の対応を運用台帳で確認済み</label>
      <label>購入時の証拠に基づく参考付与率（任意・1%は0.01） <input disabled={pending} value={referenceRate} onChange={event => { setReferenceRate(event.target.value); setAudit(null); }} inputMode="decimal" autoComplete="off" /></label>
      <div>
        <button type="button" disabled={pending || !validShop || !/^[1-9][0-9]{0,19}$/.test(orderId) || (!!manualOperationId && !manualConfirmed)} onClick={() => auditReadOnly("order")}>注文互換性を確認</button>
        <button type="button" disabled={pending || !validShop} onClick={() => auditReadOnly("webhooks")}>Webhook購読を確認</button>
      </div>
      {audit && <div role="status" aria-live="polite">
        <p>{audit.ok ? "読み取り監査完了" : "読み取り監査未完了"}。要求API: 2026-10 / 実効API: {audit.effectiveVersions.join(", ") || "未確認"} / HTTP: {audit.responses.map(r => r.status).join(", ")} / GraphQL errors: {audit.graphqlError ? "あり" : "検出なし"}</p>
        {audit.order && <>
          <p>現在金額: {audit.order.total}円 / 明細: {audit.order.lineCount}件 / 返金: {audit.order.refundCount}件 / 成功返金: {audit.order.successfulRefund}円</p>
          <p>参考差分: {audit.order.referenceDifference === null ? "根拠不足のため保留" : `${audit.order.referenceDifference}pt`}</p>
          {audit.order.reversalCompatibility && <>
            <p>返還用項目取得: {audit.order.reversalCompatibility.fieldsAvailable ? "確認済み" : "要確認"} / 原額: {audit.order.reversalCompatibility.originalAmountsValid ? "整合" : "要確認"} / 割引一覧完了: {audit.order.reversalCompatibility.discountApplicationsComplete ? "確認済み" : "要確認"}</p>
            <p>明細割引配賦: {audit.order.reversalCompatibility.discountAllocationValid ? "整合" : "要確認"} / 取引識別: {audit.order.reversalCompatibility.transactionIdentityValid ? "整合" : "要確認"} / 親取引参照: {audit.order.reversalCompatibility.parentReferencesValid ? "整合" : "要確認"} / 返金識別: {audit.order.reversalCompatibility.refundIdentityValid ? "整合" : "要確認"}</p>
            <p>割引件数: {audit.order.reversalCompatibility.discountApplicationCount} / 配賦件数: {audit.order.reversalCompatibility.allocationCount} / 親取引参照件数: {audit.order.reversalCompatibility.parentLinkCount}</p>
          </>}
          <p>参考計算のみです。購入時条件・手動補正との対応は別途確認し、自動補正・移行の実行許可には使用しません。</p>
        </>}
        {audit.webhooks && <>
          <p>API管理の購読一覧です。アプリ設定の購読は別途照合してください。</p>
          <ul>{audit.webhooks.entries.map((entry, i) => <li key={i}>{entry.topic} / {entry.host} / {entry.apiVersion} / {entry.count}件</li>)}</ul>
        </>}
      </div>}
    </section>
  );
}
