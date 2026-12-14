"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";

export default function ShopifyAuthCheck() {
  const params = useSearchParams();
  const shop = params.get("shop") || "";
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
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

  return (
    <section aria-labelledby="shopify-auth-check-title" style={{ background: "#fff", border: "1px solid #dfe3e8", borderRadius: "16px", padding: "24px" }}>
      <h2 id="shopify-auth-check-title">Shopify接続確認</h2>
      <p>現在のストアとの接続を確認します。必要な場合は既存の認証情報を更新します。ポイントや顧客データは変更しません。</p>
      <button type="button" onClick={checkConnection} disabled={pending || !validShop} aria-busy={pending}>
        {pending ? "確認中…" : "接続を確認"}
      </button>
      {!validShop && <p>Shopify管理画面からPoint MANを開いてください。</p>}
      <p role="status" aria-live="polite">{message}</p>
    </section>
  );
}
