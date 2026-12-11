const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const ts = require('typescript');
process.env.SHOPIFY_API_KEY = 'test-client-id';
process.env.SHOPIFY_API_SECRET = 'test-only-secret-never-used-in-production';
process.env.SHOPIFY_APP_URL = 'https://pointman.test';
function load(file, mocks = {}) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText;
  const mod = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${code}\n})`, { console: { ...console, error() {} }, process, Buffer, URL, Request, Headers, Response, setTimeout, clearTimeout }, { filename: file })(id => id in mocks ? mocks[id] : id === '@/lib/adminPointAdjustment' ? load('src/lib/adminPointAdjustment.ts') : id === '@/lib/pointUpdateControl' ? load('src/lib/pointUpdateControl.ts') : require(id), mod, mod.exports);
  return mod.exports;
}
const shopify = load('src/lib/shopify.ts', { '@/lib/legacyTokenWriteGuard': { assertLegacyRefreshAllowed() { throw Error('Unexpected token refresh'); } } });
const auth = load(process.env.AUTH_SOURCE || 'src/lib/shopifySessionToken.ts', { '@/lib/shopify': shopify });
const shop = 'test-store.myshopify.com';
const now = Math.floor(Date.now() / 1000);
const base = { iss: `https://${shop}/admin`, dest: `https://${shop}`, aud: process.env.SHOPIFY_API_KEY, exp: now + 60, nbf: now - 10, iat: now - 10, sub: '1' };
function sign(payload, alg = 'HS256', secret = process.env.SHOPIFY_API_SECRET) {
 const h = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
 const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
 const mac = createHmac(alg === 'HS512' ? 'sha512' : 'sha256', secret).update(`${h}.${p}`).digest('base64url');
 return `${h}.${p}.${alg === 'none' ? '' : mac}`;
}
async function check(name, token, expected, status) {
 const req = new Request(`https://pointman.test/api/admin/settings?shop=${shop}`, { headers: token === null ? {} : { authorization: `Bearer ${token}` } });
 const result = await auth.requireShopifySessionToken(req, expected);
 assert.equal(result.ok ? 200 : result.response.status, status, name);
 if (result.ok) assert.equal(result.shop, shop, name);
 console.log(`PASS ${name}`);
}
(async () => {
 await check('canonical valid token', sign(base), shop, 200);
 await check('derive authenticated shop without parameter', sign(base), undefined, 200);
 await check('missing bearer', null, shop, 401);
 await check('malformed JWT', 'invalid', shop, 401);
 await check('wrong signature', sign(base, 'HS256', 'wrong-secret'), shop, 401);
 await check('unsigned JWT', sign(base, 'none'), shop, 401);
 await check('HS512 rejected', sign(base, 'HS512'), shop, 401);
 await check('expired beyond SDK tolerance', sign({ ...base, exp: now - 30 }), shop, 401);
 await check('future nbf beyond SDK tolerance', sign({ ...base, nbf: now + 30 }), shop, 401);
 await check('wrong audience', sign({ ...base, aud: 'other-app' }), shop, 401);
 await check('other shop token', sign({ ...base, dest: 'https://other.myshopify.com', iss: 'https://other.myshopify.com/admin' }), shop, 403);
 await check('issuer destination mismatch', sign({ ...base, iss: 'https://other.myshopify.com/admin' }), shop, 401);
 for (const key of ['exp', 'nbf', 'iat', 'iss', 'dest', 'aud']) {
  const p = { ...base }; delete p[key]; await check(`missing ${key}`, sign(p), shop, 401);
 }
 const invalid = [
 ['dest slash', 'dest', `https://${shop}/`], ['dest default port', 'dest', `https://${shop}:443`],
 ['issuer default port', 'iss', `https://${shop}:443/admin`], ['dest uppercase', 'dest', `https://${shop.toUpperCase()}`],
 ['issuer uppercase', 'iss', `https://${shop.toUpperCase()}/admin`], ['issuer dot segment', 'iss', `https://${shop}/x/../admin`],
 ['dest whitespace', 'dest', ` https://${shop}`], ['dest empty query', 'dest', `https://${shop}?`],
 ['dest query', 'dest', `https://${shop}?a=1`], ['issuer slash', 'iss', `https://${shop}/admin/`],
 ['dest http', 'dest', `http://${shop}`], ['dest credentials', 'dest', `https://user@${shop}`],
 ['dest foreign host', 'dest', 'https://example.com'],
 ];
 for (const [name, key, value] of invalid) await check(name, sign({ ...base, [key]: value }), shop, 401);
 // Exercise every actual admin API handler with invalid authentication; any data access is a failure.
 const blocked = new Proxy({}, { get() { throw Error('Unexpected data access before authentication'); } });
 const mocks = { '@/lib/shopify': shopify, '@/lib/shopifySessionToken': auth, '@/lib/firebaseAdmin': { db: blocked }, '@/lib/firebase': { db: blocked }, '@/lib/point-settings': { getPointSettings: blocked }, '@/lib/legacyTokenWriteGuard': { assertLegacyRefreshAllowed: blocked } };
 const routes = ['admin/customers', 'admin/customers/initial-points-csv', 'admin/customers/sync-shopify', 'admin/customers/update-points', 'admin/logs', 'admin/redemptions', 'admin/redemptions/expire', 'admin/settings', 'check-scopes', 'products', 'logs', 'points/bulk-add', 'points/csv-bulk-add', 'use-point'];
 const { NextRequest } = require('next/server');
 for (const route of routes) {
  const handlers = load(`src/app/api/${route}/route.ts`, mocks);
  for (const method of ['GET', 'POST']) if (handlers[method]) {
   for (const [name, token, status] of [['absent', null, 401], ['malformed', 'bad', 401], ['expired', sign({ ...base, exp: now - 30 }), 401], ['other shop', sign({ ...base, dest: 'https://other.myshopify.com', iss: 'https://other.myshopify.com/admin' }), 403]]) {
    const headers = { 'content-type': 'application/json' }; if (token) headers.authorization = `Bearer ${token}`;
    const request = new NextRequest(`https://pointman.test/api/${route}?shop=${shop}`, { method, headers, ...(method === 'POST' ? { body: JSON.stringify({ shop, email: 'test@example.com', usePoints: 100 }) } : {}) });
    const response = await handlers[method](request);
    assert.equal(response.status, status, `${method} ${route} ${name}`);
    console.log(`PASS ${method} ${route} ${name}`);
   }
  }
 }
})().catch(e => { console.error(e); process.exitCode = 1; });
