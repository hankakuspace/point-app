import { db } from "@/lib/firebaseAdmin";
import { callShopifyAdminAPI } from "@/lib/shopify";
import { orderPointChangeHandler } from "@/lib/orderPointChangeHandler";

export const POST = orderPointChangeHandler(db, callShopifyAdminAPI);
