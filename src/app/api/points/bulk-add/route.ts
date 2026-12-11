import { assertPointUpdatesActive } from "@/lib/pointUpdateControl";
// src/app/api/points/bulk-add/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/firebase';
import admin from 'firebase-admin';
import { requireShopifySessionToken } from '@/lib/shopifySessionToken';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { customerId, points, reason } = body;
    const requestedShop =
      typeof body.shop === 'string' && body.shop.trim()
        ? body.shop.trim()
        : '';

    const session = await requireShopifySessionToken(req, requestedShop);

    if (!session.ok) {
      return session.response;
    }

    const shop = session.shop;

    if (!points || typeof points !== 'number') {
      return NextResponse.json({ error: 'ポイント数を指定してください' }, { status: 400 });
    }

    await db.runTransaction(async (transaction) => {
    await assertPointUpdatesActive(transaction, db);
    const customersRef = db.collection('customers');

    if (customerId) {
      // 特定顧客に付与
      const customerDoc = customersRef.doc(customerId);

      const logRef = db.collection('point_logs').doc();
      const customerSnap = await transaction.get(customerDoc);
      const customerData = customerSnap.exists ? customerSnap.data() || {} : {};

      if (!customerSnap.exists) {
        throw new Error('Customer not found');
      }
      const customerShop = typeof customerData.shop === 'string'
        ? customerData.shop.trim().toLowerCase() : '';
      if (customerShop !== shop) {
        throw new Error('Customer shop mismatch');
      }
      transaction.update(customerDoc, { points: admin.firestore.FieldValue.increment(points) },
        { lastUpdateTime: customerSnap.updateTime! });

      transaction.set(logRef, {
        customerId,
        shop,
        type: 'add',
        points,
        orderId: null,
        reason: reason || 'bulk_add',
        timestamp: new Date().toISOString(),
      });
    } else {
      // 全顧客に付与
      const snapshot = await transaction.get(customersRef.where('shop', '==', shop));
      snapshot.forEach((doc) => {
        const customerRef = customersRef.doc(doc.id);
        transaction.update(customerRef, { points: admin.firestore.FieldValue.increment(points) },
          { lastUpdateTime: doc.updateTime });

        const logRef = db.collection('point_logs').doc();

        transaction.set(logRef, {
          customerId: doc.id,
          shop,
          type: 'add',
          points,
          orderId: null,
          reason: reason || 'bulk_add',
          timestamp: new Date().toISOString(),
        });
      });
    }

    });

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'POINT_UPDATES_PAUSED') return NextResponse.json({ error: error.message }, { status: 503 });
    if (error instanceof Error && error.message === 'Customer not found') return NextResponse.json({ error: error.message }, { status: 404 });
    if (error instanceof Error && error.message === 'Customer shop mismatch') return NextResponse.json({ error: error.message }, { status: 403 });
    console.error('Error in POST /api/points/bulk-add');
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
