import assert from 'node:assert/strict';
import ts from 'typescript';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// Execute emitted ESM, matching Vercel instead of resolving .ts imports with Node's strip mode.
const runtime = mkdtempSync(join(tmpdir(), 'cloud-admin-runtime-'));
writeFileSync(join(runtime, 'package.json'), '{"type":"module"}');
symlinkSync(resolve('node_modules'), join(runtime, 'node_modules'));
for (const file of ['api/admin-provision-tenant.ts', 'src/lib/tenantProvisioning.ts', 'src/lib/tenantProducts.ts', 'src/lib/tenantAuthMetadata.ts', 'api/admin-gateway.ts', 'api/admin-session.ts', 'api/lib/cloud-admin-session.ts', 'api/lib/admin-gateway-policy.ts', 'src/lib/cloudAdminPermissions.ts']) {
 const target = join(runtime, file.replace(/\.ts$/, '.js'));
 mkdirSync(dirname(target), { recursive: true });
 writeFileSync(target, ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext }, fileName: file,
 }).outputText);
}
const { authorizeGatewayRequest: allowed } = await import(pathToFileURL(join(runtime, 'api/lib/admin-gateway-policy.js')));
const { default: sessionHandler } = await import(pathToFileURL(join(runtime, 'api/admin-session.js')));
const { default: gateway } = await import(pathToFileURL(join(runtime, 'api/admin-gateway.js')));
assert(!allowed('/auth/v1/admin/users', 'PATCH', 'landlord', { users_manage: true, profiles_manage: true }));
assert(allowed('/auth/v1/admin/users', 'POST', 'landlord', { users_manage: true, profiles_manage: true }, true));
assert(allowed('/functions/v1/get-operational-telemetry', 'GET', 'landlord', { observability: true }));
assert(!allowed('/functions/v1/get-operational-telemetry', 'POST', 'landlord', { observability: true }));
const view = { tenants_view: true };
assert(allowed('/rest/v1/tenants?select=id,name', 'GET', 'landlord', view));
assert(!allowed('/rest/v1/tenants', 'PATCH', 'landlord', view));
assert(!allowed('/rest/v1/tenants?select=*,cloud_admin_users(*)', 'GET', 'landlord', view));
assert(!allowed('/rest/v1/tenants?select=id&select=cloud_admin_users(*)', 'GET', 'landlord', view));
assert(!allowed('/rest/v1/cloud_admin_users', 'GET', 'landlord', view));
assert(!allowed('/rest/v1/tenants', 'GET', 'public', view));
assert(!allowed('//attacker.invalid/rest/v1/tenants', 'GET', 'landlord', view));
assert(!allowed('/rest/v1/%74enants', 'GET', 'landlord', view));
assert(!allowed('/rest/v1/rpc/execute_sql', 'POST', 'landlord', { settings: true }));
assert(!allowed('/auth/v1/admin/users', 'POST', 'landlord', { tenants_manage: true }));
assert(!allowed('/rest/v1/support_integration_secrets?select=*', 'GET', 'landlord', { settings: true }));
assert(allowed('/rest/v1/support_integration_secrets?select=provider,secret_last4,updated_at', 'GET', 'landlord', { settings_view: true }));
assert(!allowed('/rest/v1/support_integration_secrets?select=provider,secret_last4,updated_at&secret_ciphertext=not.is.null', 'GET', 'landlord', { settings_view: true }));
assert(allowed('/rest/v1/tenants', 'GET', 'landlord', { tenants: true }));
assert(!allowed('/rest/v1/tenants', 'GET', 'landlord', { tenants: true, tenants_view: false }));
const { default: provision } = await import(pathToFileURL(join(runtime, 'api/admin-provision-tenant.js')));
const originalFetch = globalThis.fetch;
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'server-test-secret';
let permissions = { tenants_view: true };
let active = true;
let rejectOwner = false;
const pendingOwner = '/rest/v1/erp_pending_owners';
assert(!allowed(pendingOwner, 'POST', 'landlord', { tenants_manage: true }));
let calls = [];
globalThis.fetch = async (input, init) => {
 const url = String(input); calls.push({ url, method: init?.method, body: init?.body, headers: new Headers(init?.headers) });
 if (rejectOwner && url.endsWith(pendingOwner)) return Response.json({ message: 'rejected' }, { status: 409 });
 if (url.endsWith('/auth/v1/user')) return Response.json({ id: 'auth-user', email: 'test@example.invalid' });
 if (url.includes('/rest/v1/cloud_admin_users')) return Response.json({ id: 'admin-user', auth_user_id: 'auth-user', status: active ? 'active' : 'suspended', profile_id: 'profile', cloud_admin_profiles: { is_active: true, permissions } });
 if (url.endsWith('/auth/v1/admin/users') && init?.method === 'POST') return Response.json({ id: '00000000-0000-4000-8000-000000000001' });
 if (url.endsWith('/rest/v1/rpc/create_new_tenant')) return Response.json('new-tenant');
 if (url.includes('select=id%2Cmax_pos_terminals%2Cmax_erp_users')) return Response.json([{ id: 'new-tenant', max_pos_terminals: 3, max_erp_users: 2 }]);
 return Response.json([{ id: 'tenant' }], { headers: { 'content-range': '0-0/1' } });
};
function response() {
 return { statusCode: 200, headers: {}, setHeader(k,v) { this.headers[k] = v; }, end(body) { this.body = body?.toString() || ''; } };
}
try {
 let res = response(); await sessionHandler({ method: 'GET', headers: {} }, res);
 assert.equal(res.statusCode, 401); assert.equal(calls.length, 0);
 res = response(); await sessionHandler({ method: 'GET', headers: { authorization: 'Bearer user-jwt' } }, res);
 assert.equal(res.statusCode, 200); assert.equal(JSON.parse(res.body).adminUser.id, 'admin-user');
 assert(!res.body.includes('server-test-secret'));
 active = false; res = response(); await sessionHandler({ method: 'GET', headers: { authorization: 'Bearer user-jwt' } }, res);
 assert.equal(res.statusCode, 403); active = true;
 calls = []; res = response();
 await gateway({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: { path: '/rest/v1/tenants?select=id', method: 'GET', headers: { 'accept-profile': 'landlord', apikey: 'attacker', 'x-custom': 'never-forward' } } }, res);
 assert.equal(res.statusCode, 200); assert.equal(res.headers['content-range'], '0-0/1');
 const outbound = calls.at(-1); assert.equal(outbound.headers.get('apikey'), 'server-test-secret');
 assert.equal(outbound.headers.get('x-custom'), null); assert.equal(res.headers['Cache-Control'], 'no-store');
 calls = []; res = response();
 await gateway({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: { path: '/rest/v1/tenants', method: 'PATCH', headers: {}, body: '{}' } }, res);
 assert.equal(res.statusCode, 403); assert.equal(calls.length, 2);
 res = response(); await gateway({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: { path: '/rest/v1/tenants', method: 'GET', headers: { 'accept-profile': 'public', 'content-profile': 'landlord' } } }, res);
 assert.equal(res.statusCode, 403);
 const payload = { name: 'Demo', slug: 'demo', email: 'demo@example.invalid', contactName: 'Demo', contactEmail: 'demo@example.invalid', city: 'Santo Domingo', maxPosTerminals: 3, maxErpUsers: 2 };
 calls = []; res = response();
 await provision({ method: 'POST', headers: {}, body: payload }, res);
 assert.equal(res.statusCode, 401); assert.equal(calls.length, 0);
 calls = []; res = response();
 await provision({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: payload }, res);
 assert.equal(res.statusCode, 403); assert.equal(calls.length, 2);
 permissions = { tenants_manage: true };
 res = response();
 await provision({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: payload }, res);
 assert.equal(res.statusCode, 200, res.body);
 assert.equal(JSON.parse(res.body).tenantId, 'new-tenant');
 assert.equal(JSON.parse(res.body).tempPassword.length, 14);
 assert(!res.body.includes('server-test-secret'));
 const createdUser = calls.find(call => call.url.endsWith('/auth/v1/admin/users') && call.method === 'POST');
 assert.equal(JSON.parse(createdUser.body).user_metadata.must_change_password, true);
 const expectedOwner = { cloud_tenant_id: 'new-tenant', user_id: '00000000-0000-4000-8000-000000000001' };
 assert.deepEqual(calls.filter(c => c.url.endsWith(pendingOwner)).map(c => JSON.parse(c.body)), [expectedOwner]);
 for (const type of ['erp_only', 'pos_only']) {
  calls = []; res = response();
  await provision({ method: 'POST', headers: { authorization: 'Bearer user-jwt' },
   body: { ...payload, type, contactEmail: 'other@example.invalid', user_id: 'ignored', cloud_tenant_id: 'ignored' } }, res);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(calls.filter(c => c.url.endsWith(pendingOwner)).map(c => JSON.parse(c.body)),
   type === 'pos_only' ? [] : [expectedOwner]);
 }
 rejectOwner = true; calls = []; res = response();
 await provision({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: payload }, res);
 assert.equal(res.statusCode, 500);
 assert(!calls.some(c => c.url.endsWith('/subscriptions')));
 assert(calls.some(c => c.method === 'DELETE' && c.url.includes('/tenants?id=eq.new-tenant')));
 assert(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/users/' + expectedOwner.user_id)));
 rejectOwner = false;
 active = false; calls = []; res = response();
 await provision({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: payload }, res);
 assert.equal(res.statusCode, 403); assert.equal(calls.length, 2); active = true;
 permissions = { tenants: true }; res = response();
 await provision({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: payload }, res);
 assert.equal(res.statusCode, 200, 'legacy tenant managers retain access');
 res = response();
 await provision({ method: 'POST', headers: { authorization: 'Bearer user-jwt' }, body: {} }, res);
 assert.equal(res.statusCode, 400);
 console.log('PASS: tenant provisioning for tenant managers without global Auth privileges');
 console.log('PASS: gateway policies, bootstrap, suspended actor, authorization, SSRF, secret isolation and response headers');
} finally { globalThis.fetch = originalFetch; }
