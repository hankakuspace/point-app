type Attempt = { signature: string; operations: Record<string, string> };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

// Persist before the first request, so a timeout or same-tab reload retains its identity.
export function prepareAdjustmentAttempt(store: Store, key: string, signature: string, ids: string[], uuid: () => string): Attempt {
  const receiptKey = key + ":" + signature;
  const value = store.getItem(receiptKey);
  if (value) {
    const saved = JSON.parse(value) as Attempt;
    if (saved.signature === signature && ids.every(id => typeof saved.operations?.[id] === "string")) return saved;
  }
  const attempt = { signature, operations: Object.fromEntries(ids.map(id => [id, uuid()])) };
  store.setItem(receiptKey, JSON.stringify(attempt));
  return attempt;
}

export function completeAdjustmentAttempt(store: Store, key: string, signature: string) {
  const receiptKey = key + ":" + signature;
  const saved = store.getItem(receiptKey);
  if (saved && (JSON.parse(saved) as Attempt).signature === signature) store.removeItem(receiptKey);
}
