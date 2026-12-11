import {createHash} from 'node:crypto';
export const shopDomain = value => {
 if(!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(value||''))throw Error('INVALID_SHOP');return value;
};
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function windowQuery(from,to){
 if(!/^\d{4}-\d\d-\d\dT.*Z$/.test(from||'')||!/^\d{4}-\d\d-\d\dT.*Z$/.test(to||'')||!Number.isFinite(Date.parse(from))||Date.parse(from)>=Date.parse(to)||Date.parse(to)-Date.parse(from)>31*86400000)throw Error('INVALID_UTC_WINDOW_MAX31D');
 return `updated_at:>=${new Date(from).toISOString()} updated_at:<=${new Date(to).toISOString()}`;
}
export async function collectOrders(queryAPI,from,to){
 const query=windowQuery(from,to),rows=[],seen=new Set();let after=null;
 for(let page=0;page<1000;page++){
  const data=await queryAPI(`query RecoveryOrders($query:String!,$after:String){orders(first:50,after:$after,query:$query,sortKey:UPDATED_AT){nodes{id legacyResourceId name updatedAt processedAt edited cancelledAt displayFinancialStatus currencyCode customer{legacyResourceId} totalPriceSet{shopMoney{amount}} subtotalPriceSet{shopMoney{amount}} discountCodes lineItems(first:250){nodes{quantity originalUnitPriceSet{shopMoney{amount}} totalDiscountSet{shopMoney{amount}} product{legacyResourceId}} pageInfo{hasNextPage}}} pageInfo{hasNextPage endCursor}}}`,{query,after});
  const c=data.orders;if(!c?.nodes||!c.pageInfo)throw Error('INVALID_ORDERS_RESPONSE');
  for(const order of c.nodes){if(seen.has(order.id))throw Error('UNSTABLE_ORDER_PAGINATION');seen.add(order.id);rows.push(order)}
  if(!c.pageInfo.hasNextPage)return rows;
  if(!c.pageInfo.endCursor||c.pageInfo.endCursor===after)throw Error('INVALID_ORDER_CURSOR');after=c.pageInfo.endCursor;
 }
 throw Error('ORDER_PAGE_LIMIT_INCOMPLETE');
}
export function orderPayload(order){
 if(!/^[1-9][0-9]*$/.test(String(order.legacyResourceId))||!Number.isSafeInteger(Number(order.legacyResourceId)))throw Error('UNSAFE_ORDER_ID');
 // Changed/refunded/cancelled orders remain visible in the recovery plan, never auto-reconstructed.
 if(order.edited||order.cancelledAt||order.displayFinancialStatus!=='PAID'||order.currencyCode!=='JPY'||order.lineItems?.pageInfo?.hasNextPage||order.discountCodes?.length) return null;
 const cid=String(order.customer?.legacyResourceId||'');if(!/^[1-9][0-9]*$/.test(cid))return null;
 const total=order.totalPriceSet?.shopMoney?.amount,subtotal=order.subtotalPriceSet?.shopMoney?.amount;
 if(!(Number(total)>0)||!Number.isFinite(Number(subtotal)))return null;
 return {id:String(order.legacyResourceId),customer:{id:cid},total_price:total,subtotal_price:subtotal,financial_status:'paid',discount_codes:[],line_items:order.lineItems.nodes.map(l=>({product_id:l.product?.legacyResourceId||null,price:l.originalUnitPriceSet.shopMoney.amount,quantity:l.quantity,total_discount:l.totalDiscountSet.shopMoney.amount}))};
}
export async function classify(db,shop,order){
 const id=String(order.legacyResourceId),purchase=await db.doc('point_logs/purchase_'+id).get(),pending=await db.doc(`point_logs/pending_purchase_${shop}_${id}`).get();
 const marker=purchase.data();
 if(purchase.exists)return {state:marker.shop===shop?'processed':'conflict',id};
 // Includes redemption-only/zero point cases that lack a positive purchase marker.
 const uses=await db.collection('point_logs').where('orderId','==',id).get();
 if(uses.docs.some(d=>d.data().shop!==shop))return {state:'conflict',id};
 if(uses.docs.some(d=>d.data().type==='use'))return {state:'processed_use_review',id};
 if(pending.exists)return {state:pending.data().status==='resolved'?'resolved_review':'pending',id};
 return {state:orderPayload(order)?'missing':'manual_review',id};
}
