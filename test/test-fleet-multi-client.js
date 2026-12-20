import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { WebSocket, WebSocketServer } from 'ws';
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from '@modelcontextprotocol/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { FleetGateway } from '../dist/remote-device/fleet/fleet-gateway.js';
import { FleetChannel } from '../dist/remote-device/fleet/fleet-channel.js';
import { fingerprintPublicKey } from '../dist/remote-device/fleet/identity.js';
import { FleetGatewayPluginBackend } from '../dist/remote-device/fleet/gateway-plugin-backend.js';
import { createFleetOAuthPluginHttpServer } from '../dist/remote-device/fleet/oauth-plugin-server.js';
import { SingleUserOAuthProvider } from '../dist/remote-device/fleet/single-user-oauth.js';
import { LocalAdminSecurity } from '../dist/remote-device/fleet/local-admin-security.js';
import { createFleetAdminHttpServer } from '../dist/remote-device/fleet/admin-server.js';
import { adminSession } from './fleet-admin-session.js';

const temp = await mkdtemp(join(tmpdir(), 'lcm-multi-client-'));
const statePath = join(temp, 'oauth.json');
const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const device = { hostname: 'FIXTURE', publicKeyPem, publicKeyFingerprint: fingerprintPublicKey(publicKeyPem) };
const gateway = new FleetGateway({ devices: [device], callRecordLimit: 4 });
const backend = new FleetGatewayPluginBackend({ gateway, callTimeoutMs: 10000 });
const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(wss, 'listening');
wss.on('connection', socket => gateway.acceptSocket({
    get readyState() { return socket.readyState; },
    send: data => socket.send(data), close: (c, r) => socket.close(c, r),
    onMessage: h => socket.on('message', d => h(d.toString())),
    onClose: h => socket.on('close', h), onError: h => socket.on('error', h),
}));
let release;
const waiting = new Promise(resolve => { release = resolve; });
const received = [];
const channel = new FleetChannel({
    url: 'ws://127.0.0.1:' + wss.address().port, ...device, privateKey, policyRevision: 'fixture',
    authorize: () => false, authorizeDevice: h => h === device.hostname, socketFactory: url => new WebSocket(url),
    execute: async (name, args) => {
        received.push({ name, args });
        if (args.path === 'slow') await waiting;
        return { content: [{ type: 'text', text: 'FIXTURE ' + (args.path ?? name) }] };
    },
});
const issuerUrl = new URL('https://mcp.example.test/');
const resourceUrl = new URL('/mcp', issuerUrl);
const options = { issuerUrl, resourceUrl, statePath };
const provider = new SingleUserOAuthProvider(options);
const secret = randomBytes(32).toString('base64url');
const approvalUrl = new URL('http://127.0.0.1/oauth/local-approve');
const adminOptions = {
    projects: [], oauthProvider: provider,
    security: new LocalAdminSecurity(approvalUrl.origin, secret),
};
const admin = createFleetAdminHttpServer(gateway, adminOptions);
admin.listen(0, '127.0.0.1');
await once(admin, 'listening');
approvalUrl.port = String(admin.address().port);
adminOptions.security = new LocalAdminSecurity(approvalUrl.origin, secret);
const base = approvalUrl.origin + '/admin';
const server = createFleetOAuthPluginHttpServer({ backend, provider, issuerUrl, resourceUrl, approvalUrl });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const session = await adminSession(approvalUrl.origin, secret);
const status = async () => (await fetch(base + '/api/binding', { headers: session.headers })).json();
const clients = [];
const asJson = result => JSON.parse(result.content[0].text);
const call = (client, name, args = {}, meta = {}) => client.callTool({ name, arguments: args, _meta: meta });
const history = async client => asJson(await call(client, 'list_remote_tool_calls')).calls;
const read = (client, path) => call(client, 'read_file', { hostname: device.hostname, path });
const tokenRequest = payload => fetch(origin + '/token', { method: 'POST', body: new URLSearchParams(payload) });

async function register(name, uri) {
    const response = await fetch(origin + '/register', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: name, redirect_uris: [uri], token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
            scope: 'fleet:read fleet:write offline_access' }),
    });
    assert.equal(response.status, 201);
    return response.json();
}

async function grant(client, scope, mode = 'add') {
    const verifier = randomBytes(48).toString('base64url');
    const params = new URLSearchParams({
        response_type: 'code', client_id: client.client_id, redirect_uri: client.redirect_uris[0],
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256', resource: resourceUrl.href, scope,
    });
    const response = await fetch(origin + '/authorize?' + params, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const approval = new URL(response.headers.get('location'));
    const request_id = approval.searchParams.get('request_id');
    const pending = provider.getPendingAuthorization(request_id);
    assert(pending);
    const review = await fetch(base + '/approve?' + approval.searchParams, { headers: session.headers });
    const html = await review.text();
    assert.equal(review.status, 200);
    assert(!html.includes('<i>'));
    assert(html.includes(new URL(client.redirect_uris[0]).origin));
    const expectedBindingId = (await status()).activeBinding?.id ?? '';
    if (expectedBindingId) assert.match(html, /name="mode" value="add" checked/);
    const fields = { request_id, expectedBindingId, user_code: pending.userCode, csrf: session.csrf };
    const submit = changes => fetch(base + '/approve', {
        method: 'POST', redirect: 'manual', headers: session.headers, body: new URLSearchParams({ ...fields, ...changes }),
    });
    assert.equal((await submit({ mode, csrf: 'bad' })).status, 403);
    assert.equal((await submit({ mode, user_code: 'wrong' })).status, 400);
    assert.equal((await submit({ mode: 'other' })).status, 400);
    if (expectedBindingId) assert.equal((await submit({})).status, 400);
    const approved = await submit({ mode });
    assert.equal(approved.status, 303);
    assert.equal((await submit({ mode })).status, 400);
    const callback = new URL(approved.headers.get('location'));
    assert.equal(callback.origin, new URL(client.redirect_uris[0]).origin);
    const result = await tokenRequest({ grant_type: 'authorization_code', client_id: client.client_id,
        code: callback.searchParams.get('code'), code_verifier: verifier, redirect_uri: client.redirect_uris[0], resource: resourceUrl.href });
    assert.equal(result.status, 200);
    return result.json();
}

async function connect(tokens, modern = false) {
    const info = { name: 'test', version: '1' };
    const client = modern ? new ModernClient(info, { versionNegotiation: { mode: { pin: '2026-07-28' } } }) : new Client(info);
    const Transport = modern ? ModernTransport : StreamableHTTPClientTransport;
    clients.push(client);
    await client.connect(new Transport(new URL(origin + '/mcp'), {
        requestInit: { headers: { authorization: 'Bearer ' + tokens.access_token } },
    }));
    assert.equal((await client.listTools()).tools.length, 31);
    return client;
}

async function revoke(id, headers = session.headers) {
    return (await fetch(base + '/api/binding/revoke', { method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ expectedBindingId: id }) })).status;
}

async function sdkDiscovery() {
    // The SDK sees the advertised HTTPS origin. Only the test's loopback
    // listener receives traffic, even for discovery or redirects.
    const routes = [];
    async function localFetch(url, options) {
        const parsed = new URL(url);
        assert.equal(parsed.origin, issuerUrl.origin);
        routes.push(parsed.pathname);
        return fetch(origin + parsed.pathname + parsed.search, { ...options, redirect: 'manual' });
    }
    let registration, tokens, verifier, target;
    const redirect = 'http://127.0.0.1:42123/return';
    const client = {
        redirectUrl: new URL(redirect),
        clientMetadata: {
            client_name: 'SDK discovery', redirect_uris: [redirect], response_types: ['code'],
            grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none',
        },
        clientInformation: () => registration,
        saveClientInformation: value => { registration = value; },
        tokens: () => tokens, saveTokens: value => { tokens = value; },
        saveCodeVerifier: value => { verifier = value; }, codeVerifier: () => verifier,
        redirectToAuthorization: url => { target = url; },
    };
    const opts = { serverUrl: resourceUrl, fetchFn: localFetch };
    assert.equal(await auth(client, opts), 'REDIRECT');
    assert.equal(target.searchParams.get('resource'), resourceUrl.href);
    assert(target.searchParams.get('scope').split(' ').includes('fleet:read'));
    const request = await localFetch(target);
    assert.equal(request.status, 302);
    const requestId = new URL(request.headers.get('location')).searchParams.get('request_id');
    const pending = provider.getPendingAuthorization(requestId);
    const original = (await status()).activeBinding;
    const callback = await provider.completeLocalApproval(requestId, pending.userCode, original.id, 'add');
    assert.equal(await auth(client, { ...opts, authorizationCode: callback.searchParams.get('code') }), 'AUTHORIZED');
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/register', '/token']) {
        assert(routes.includes(path), path);
    }
    const sdkClient = await connect(tokens);
    assert.equal((await read(sdkClient, 'sdk')).content[0].text, 'FIXTURE sdk');
    const current = await status();
    assert.deepEqual(current.activeBinding, original);
    const grant = current.connections.find(c => c.clientName === 'SDK discovery');
    assert.equal(await revoke(grant.id), 200);
    await assert.rejects(provider.verifyAccessToken(tokens.access_token));
}

async function verifyAdminPage() {
    const page = await fetch(base, { headers: session.headers });
    const dom = new JSDOM(await page.text(), { url: base, runScripts: 'outside-only' });
    const { window } = dom;
    try {
        window.fetch = async url => {
            const path = new URL(url, base).pathname;
            if (path !== '/admin/api/binding') return Response.json({ ok: true, devices: [], usage: {} });
            return fetch(approvalUrl.origin + path, { headers: session.headers });
        };
        window.eval(window.document.querySelector('script').textContent);
        await window.binding();
        assert.equal(window.document.querySelectorAll('#binding article').length, 3);
        assert.equal(window.document.querySelector('#binding i'), null);
        assert.equal(window.document.querySelectorAll('#profiles details').length, 6);
        assert(window.document.querySelector('#profiles').textContent.includes(resourceUrl.href));
    } finally { window.close(); }
}

try {
    channel.start();
    const deadline = Date.now() + 4000;
    while (!gateway.listKnownDeviceStatuses()[0].online && Date.now() < deadline) await delay(10);
    assert(gateway.listKnownDeviceStatuses()[0].online);
    assert.equal((await fetch(base + '/api/binding')).status, 401);
    const a = await register('Primary', 'https://chat.example.test/oauth');
    const b = await register('<i>Editor</i>', 'http://127.0.0.1:43133/callback');
    const first = await grant(a, 'fleet:read fleet:write offline_access');
    const original = await status();
    assert.equal((await state()).schemaVersion, 2);
    const one = await connect(first);
    const second = await grant(b, 'fleet:read offline_access');
    const third = await grant(b, 'fleet:read');
    const snapshot = await status();
    assert.equal(snapshot.connections.length, 3);
    assert.deepEqual(snapshot.activeBinding, original.activeBinding);
    assert.deepEqual(snapshot.owner, original.owner);
    assert.equal((await state()).schemaVersion, 3);
    assert.equal(snapshot.profiles.length, 6);
    assert(snapshot.profiles.every(p => p.snippet.includes(resourceUrl.href)));
    for (const p of snapshot.profiles.slice(2)) JSON.parse(p.snippet);
    assert(!JSON.stringify(snapshot).includes(second.access_token));
    assert(!JSON.stringify(snapshot).includes(b.client_id));
    await verifyAdminPage();
    const two = await connect(second, true);
    const three = await connect(third);
    const responses = await Promise.all([read(one, 'one'), read(two, 'two'), read(three, 'three')]);
    assert.deepEqual(responses.map(r => r.content[0].text), ['FIXTURE one', 'FIXTURE two', 'FIXTURE three']);
    const histories = await Promise.all([one, two, three].map(history));
    assert.deepEqual(histories.map(rows => rows.length), [1, 1, 1]);
    assert.equal(new Set(histories.map(([row]) => row.callId)).size, 3);
    assert(!JSON.stringify([histories, received]).includes(snapshot.activeBinding.id));
    assert.equal((await call(three, 'write_file', { hostname: device.hostname, path: 'deny', content: 'deny' })).isError, true);
    assert.equal(received.length, 3);
    const held = asJson(await read(two, 'slow'));
    assert.equal(held.status, 'running');
    const result = c => call(c, 'get_tool_result', { call_id: held.call_id }, { bindingId: snapshot.connections[1].id });
    assert.equal((await result(one)).isError, true);
    assert.equal((await result(three)).isError, true);
    for (let n = 0; n < 5; n++) await call(one, 'ping', { hostname: device.hostname });
    assert.equal(asJson(await result(two)).status, 'pending');
    release();
    await onceCompleted();
    async function onceCompleted() {
        const deadline = Date.now() + 1500;
        while (gateway.getCallRecord(held.call_id)?.status === 'pending' && Date.now() < deadline) await delay(10);
    }
    assert.equal(asJson(await result(two)).result.content[0].text, 'FIXTURE slow');
    assert.equal((await result(three)).isError, true);
    assert.equal(received.filter(item => item.args.path === 'slow').length, 1);
    const restart = new SingleUserOAuthProvider(options);
    for (const token of [first, second, third]) await restart.verifyAccessToken(token.access_token);
    assert.deepEqual(await restart.bindingStatus(), await provider.bindingStatus());
    await provider.revokeToken(b, { token: first.access_token });
    await provider.verifyAccessToken(first.access_token);
    assert.equal((await tokenRequest({ grant_type: 'refresh_token', client_id: a.client_id, refresh_token: second.refresh_token })).status, 400);
    const renewed = await tokenRequest({ grant_type: 'refresh_token', client_id: b.client_id, refresh_token: second.refresh_token });
    assert.equal(renewed.status, 200);
    const refreshed = await renewed.json();
    assert.equal(asJson(await result(await connect(refreshed))).status, 'completed');
    await sdkDiscovery();
    const replace = await grant(a, 'fleet:read', 'replace');
    await assert.rejects(provider.verifyAccessToken(first.access_token));
    for (const t of [replace, refreshed, third]) await provider.verifyAccessToken(t.access_token);
    assert.equal(await revoke(snapshot.activeBinding.id), 400);
    assert.equal(await revoke(snapshot.connections[1].id, { ...session.headers, origin: 'https://other.test' }), 403);
    assert.equal(await revoke(snapshot.connections[1].id), 200);
    await assert.rejects(provider.verifyAccessToken(refreshed.access_token));
    await assert.rejects(provider.exchangeRefreshToken(b, refreshed.refresh_token));
    // Bearer resource failures use invalid_token. The token endpoint still uses invalid_grant.
    const rejected = await fetch(origin + '/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + refreshed.access_token,
            accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(rejected.status, 401);
    assert.match(rejected.headers.get('www-authenticate'), /error="invalid_token"/);
    assert.match(rejected.headers.get('www-authenticate'), /resource_metadata=/);
    assert.equal((await rejected.json()).error, 'invalid_token');
    const rejectedRefresh = await tokenRequest({ grant_type: 'refresh_token',
        client_id: b.client_id, refresh_token: refreshed.refresh_token });
    assert.equal(rejectedRefresh.status, 400);
    assert.equal((await rejectedRefresh.json()).error, 'invalid_grant');
    await provider.verifyAccessToken(third.access_token);
    assert.equal(await revoke((await status()).activeBinding.id), 200);
    assert.equal((await status()).activeBinding, null);
    await provider.verifyAccessToken(third.access_token);
    assert.equal(await revoke(snapshot.connections[2].id), 200);
    assert.equal((await state()).schemaVersion, 2);
    assert.equal((await status()).connections.length, 0);
    assert.deepEqual((await status()).owner, original.owner);
    console.log('PASS 3 grants / 2 registered clients, DCR + PKCE, LAN UI, dual MCP, async isolation, refresh, replace, revoke, restart and v2 return');
} finally {
    release();
    for (const client of clients) await client.close().catch(() => {});
    await channel.stop();
    await gateway.stop();
    for (const s of [server, admin, wss]) await new Promise(done => s.close(done));
    await rm(temp, { recursive: true, force: true });
}
