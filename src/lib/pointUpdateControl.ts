import type { Firestore, Transaction } from "firebase-admin/firestore";
// Global financial write fence. Missing flag preserves existing behavior; malformed flag fails closed.
export async function assertPointUpdatesActive(transaction: Transaction, db: Firestore) {
  const snapshot = await transaction.get(db.collection("settings").doc("default"));
  const value = snapshot.data()?.pointUpdatesPaused;
  if (value !== undefined && value !== false) throw new Error("POINT_UPDATES_PAUSED");
}

// Admission check before external effects. Final writes MUST also read the fence in their transaction.
export async function checkPointUpdatesActive(db: Firestore) {
  await db.runTransaction(async (transaction) => assertPointUpdatesActive(transaction, db));
}
