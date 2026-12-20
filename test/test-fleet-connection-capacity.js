import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SingleUserOAuthProvider } from '../dist/remote-device/fleet/single-user-oauth.js';

const root = await mkdtemp(join(tmpdir(), 'lcm-connection-limit-'));
const options = {
    issuerUrl: new URL('https://example.test/'), resourceUrl: new URL('https://example.test/mcp'),
    statePath: join(root, 'state.json'),
};
const provider = new SingleUserOAuthProvider(options);
const client = { client_id: 'test', redirect_uris: ['http://localhost:4321/callback'], token_endpoint_auth_method: 'none' };
async function pending() {
    let location;
    await provider.authorize(client, { redirectUri: client.redirect_uris[0], codeChallenge: 'fixture',
        scopes: ['fleet:read'], resource: options.resourceUrl }, { redirect: (_, url) => { location = new URL(url); } });
    return provider.getPendingAuthorization(location.searchParams.get('request_id'));
}
const issue = async (p, id) => provider.completeLocalApproval(p.requestId, p.userCode, id, 'add');
const exchange = url => provider.exchangeAuthorizationCode(client, url.searchParams.get('code'), '', client.redirect_uris[0], options.resourceUrl);
const saved = async () => JSON.parse(await readFile(options.statePath, 'utf8'));
try {
    await provider.clientsStore.registerClient(client);
    await assert.rejects(provider.authorize(client, { redirectUri: client.redirect_uris[0], codeChallenge: 'fixture',
        scopes: [], resource: options.resourceUrl }, {}), /request fleet:read/);
    const initial = await exchange(await issue(await pending(), null));
    const v2 = await saved();
    const id = v2.activeBinding.id;
    const stale = await pending();
    await assert.rejects(issue(stale, 'wrong'), /binding changed/);
    const same = await pending();
    const duplicate = await Promise.allSettled([issue(same, id), issue(same, id)]);
    assert.equal(duplicate.filter(r => r.status === 'fulfilled').length, 1);
    const secondCode = duplicate.find(r => r.status === 'fulfilled').value;
    const requests = await Promise.all(Array.from({ length: 49 }, pending));
    const approvals = await Promise.allSettled(requests.map(p => issue(p, id)));
    assert.equal(approvals.filter(r => r.status === 'fulfilled').length, 48);
    assert.match(approvals.find(r => r.status === 'rejected').reason.message, /connection limit/);
    const view = await provider.bindingStatus();
    assert.equal(new Set(view.connections.map(b => b.id)).size, 50);
    assert.deepEqual(view.activeBinding, v2.activeBinding);
    const v3 = await saved();
    assert.equal(v3.schemaVersion, 3);
    const extra = view.connections.slice(1);
    const pendingCode = approvals.find(r => r.status === 'fulfilled').value;
    await provider.revokeBinding(extra[1].id);
    await assert.rejects(exchange(pendingCode), /invalid|revoked/);
    const second = await exchange(secondCode);
    const concurrent = await Promise.all([initial, second].map(t => provider.exchangeRefreshToken(client, t.refresh_token)));
    await Promise.all(extra.filter(b => b.id !== extra[1].id).map(b => provider.revokeBinding(b.id)));
    const back = await saved();
    assert.equal(back.schemaVersion, 2);
    assert(!('additionalBindings' in back));
    assert.deepEqual(back.activeBinding, v2.activeBinding);
    const reboot = new SingleUserOAuthProvider(options);
    await reboot.verifyAccessToken(concurrent[0].access_token);
    await assert.rejects(reboot.verifyAccessToken(concurrent[1].access_token));
    await assert.rejects(reboot.exchangeRefreshToken(client, initial.refresh_token));
    await reboot.exchangeRefreshToken(client, concurrent[0].refresh_token);
    for (const bad of [
        { ...v3, schemaVersion: 2 },
        { ...v3, additionalBindings: [] },
        { ...v3, additionalBindings: [v3.activeBinding] },
    ]) {
        await writeFile(options.statePath, JSON.stringify(bad));
        await assert.rejects(new SingleUserOAuthProvider(options).bindingStatus(), /invalid OAuth/);
    }
    console.log('PASS 50 independent grants, capacity, concurrent refresh, pending code isolation, stale/duplicate approval, v3 -> v2 without reviving old refresh');
} finally {
    await rm(root, { recursive: true, force: true });
}
