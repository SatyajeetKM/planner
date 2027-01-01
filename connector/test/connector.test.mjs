// Runs the built connector in Cloudflare's own runtime against the Firebase emulators and the real firestore.rules.
// Only Google's sign-in page and Claude's published identity are stand-ins. Run with: npm test
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Miniflare, Response as MfResponse, convertV4MiniflareOptions } from 'miniflare';

const OWNER = 'owner@example.com', STRANGER = 'stranger@example.com';
const PROJECT = 'zippy-haiku-518419-e6', EMU = 'demo-planner';
const CLIENT = 'https://claude.ai/oauth/client-metadata', CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const AUTH = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts';
const FS = `http://127.0.0.1:8080/v1/projects/${EMU}/databases/(default)/documents`;
const ADMIN = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };

let mf, base, google = OWNER, beforeCommit = null, refreshDown = false;
const sessions = new Map(), seenTokens = [];
const json = (v, status = 200) => new MfResponse(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const idpSignIn = async email => (await fetch(`${AUTH}:signInWithIdp?key=x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
  requestUri: 'http://localhost', returnSecureToken: true,
  postBody: `providerId=google.com&id_token=${encodeURIComponent(JSON.stringify({ sub: email, email, email_verified: true }))}`,
}) })).json();

// Everything the connector sends to the internet passes through here.
async function outside(req) {
  const url = new URL(req.url), body = req.method === 'POST' ? await req.text() : undefined;
  const pass = async to => { const r = await fetch(to, { method: req.method, headers: Object.fromEntries(['authorization', 'content-type'].filter(h => req.headers.get(h)).map(h => [h, req.headers.get(h)])), body }); return new MfResponse(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } }); };
  if (url.href === CLIENT) return json({ client_id: CLIENT, client_name: 'Claude <b>', redirect_uris: [CALLBACK, 'https://evil.example/cb'], token_endpoint_auth_method: 'none' });
  if (url.pathname.endsWith(':createAuthUri')) {
    const state = randomBytes(12).toString('hex'), sessionId = randomBytes(12).toString('hex');
    sessions.set(sessionId, state);
    return json({ sessionId, authUri: `https://accounts.google.com/o/oauth2/auth?state=${state}&redirect_uri=${JSON.parse(body).continueUri}` });
  }
  if (url.pathname.endsWith(':signInWithIdp')) {
    const b = JSON.parse(body);
    if (sessions.get(b.sessionId) !== new URL(b.requestUri).searchParams.get('state')) return json({ error: { message: 'INVALID_SESSION_ID' } }, 400);
    const r = await idpSignIn(google); seenTokens.push(r.refreshToken, r.idToken, r.localId);
    return json(r);
  }
  if (url.host === 'securetoken.googleapis.com') return refreshDown ? json({ error: { message: 'USER_DISABLED secret-detail' } }, 400) : pass(`http://127.0.0.1:9099/securetoken.googleapis.com/v1/token?key=x`);
  if (url.host === 'firestore.googleapis.com') {
    if (url.pathname.endsWith(':commit') && beforeCommit) { const f = beforeCommit; beforeCommit = null; await f(); }
    const r = await fetch(`http://127.0.0.1:8080${url.pathname.replaceAll(PROJECT, EMU)}`, { method: req.method, headers: { authorization: req.headers.get('authorization'), 'content-type': 'application/json' }, body: body?.replaceAll(PROJECT, EMU) });
    return new MfResponse(await r.text(), { status: r.status });
  }
  throw new Error(`Unexpected request to ${url.host}`);
}

const http = (path, init = {}) => mf.dispatchFetch(new URL(path, base).href, { redirect: 'manual', ...init });
const cookiesOf = r => r.headers.getSetCookie().map(c => c.split(';')[0]).filter(c => !c.endsWith('='));
const authorizeUrl = (challenge, extra = {}) => `/authorize?${new URLSearchParams({ response_type: 'code', client_id: CLIENT, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 'claude-state', scope: 'tasks offline_access', resource: `${base}/mcp`, ...extra })}`;
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
async function toGoogle(challenge) {
  const consent = await http(authorizeUrl(challenge)); assert.equal(consent.status, 200);
  const html = await consent.text(), jar = cookiesOf(consent), handle = html.match(/name="handle" value="([^"]+)"/)[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
  const post = (cookie = jar.join('; ')) => http('/authorize', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ handle, decision: 'approve' }).toString() });
  return { consent, html, jar, post };
}
async function signIn(email = OWNER) {
  google = email;
  const { verifier, challenge } = pkce(), step = await toGoogle(challenge), go = await step.post();
  assert.equal(go.status, 302);
  const to = new URL(go.headers.get('location')); assert.equal(to.host, 'accounts.google.com');
  const jar = [...step.jar, ...cookiesOf(go)].join('; ');
  const back = `/callback?state=${to.searchParams.get('state')}&code=google-code`;
  return { verifier, jar, back, done: await http(back, { headers: { cookie: jar } }) };
}
const token = body => http('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: CLIENT, ...body }).toString() });
async function connect(email) {
  const s = await signIn(email), to = new URL(s.done.headers.get('location'));
  const r = await token({ grant_type: 'authorization_code', code: to.searchParams.get('code'), redirect_uri: CALLBACK, code_verifier: s.verifier });
  return { ...(await r.json()), code: to.searchParams.get('code'), verifier: s.verifier, to };
}
const rpc = (access, method, params = {}, headers = {}) => http('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(access ? { authorization: `Bearer ${access}` } : {}), ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
const body = async r => { const t = await r.text(); return JSON.parse(t.startsWith('{') ? t : t.split('\n').find(l => l.startsWith('data: {')).slice(6)); };
async function call(access, name, args = {}) {
  const r = (await body(await rpc(access, 'tools/call', { name, arguments: args }))).result;
  return { error: r.isError, text: r.content[0].text, get data() { return JSON.parse(r.content[0].text); } };
}

let uid, me;
const doc = k => `${FS}/planner/${uid}/items/${encodeURIComponent(encodeURIComponent(k))}`;
const put = (c, id, data, seq = 1) => fetch(doc(`${c}/${id}`), { method: 'PATCH', headers: ADMIN, body: JSON.stringify({ fields: { c: { stringValue: c }, id: { stringValue: id }, data: { stringValue: JSON.stringify(data) }, purged: { booleanValue: false }, seq: { integerValue: String(seq) }, at: { timestampValue: new Date().toISOString() } } }) });
const setSeq = n => fetch(`${FS}/planner/${uid}`, { method: 'PATCH', headers: ADMIN, body: JSON.stringify({ fields: { seq: { integerValue: String(n) } } }) });
const getSeq = async () => Number((await (await fetch(`${FS}/planner/${uid}`, { headers: ADMIN })).json()).fields.seq.integerValue);
const stored = async id => { const d = await (await fetch(doc(`tasksById/${id}`), { headers: ADMIN })).json(); return { task: JSON.parse(d.fields.data.stringValue), fields: d.fields }; };
const task = (id, o = {}) => ({ id, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', deletedAt: null, title: id, notes: 'private notes', section: 'inbox', parentId: null, sortOrder: 0, status: 'todo', priority: 'medium', dueDate: null, archivedAt: null, googleId: 'g-' + id, ...o });

before(async () => {
  const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8').replace('YOUR_EMAIL@gmail.com', OWNER);
  const r = await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${EMU}:securityRules`, { method: 'PUT', body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: rules }] } }) });
  assert.equal(r.status, 200);
  await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${EMU}/databases/(default)/documents`, { method: 'DELETE' });
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, scriptPath: new URL('../dist/index.js', import.meta.url).pathname, compatibilityDate: '2026-12-01', compatibilityFlags: ['global_fetch_strictly_public'], kvNamespaces: ['OAUTH_KV'], outboundService: outside }));
  base = (await mf.ready).origin;
  uid = (await idpSignIn(OWNER)).localId;
  await setSeq(1);
  await put('tasksById', 'a', task('a', { section: 'work', dueDate: '2026-12-31', priority: 'high' }));
  await put('tasksById', 'a1', task('a1', { section: 'work', parentId: 'a' }));
  await put('tasksById', 'gone', task('gone', { deletedAt: '2026-12-02T00:00:00.000Z' }));
  await put('tasksById', 'gone1', task('gone1', { parentId: 'gone' }));
  await put('tasksById', 'finished', task('finished', { status: 'done' }));
  await put('notesById', 'n', { id: 'n', title: 'secret note' });
  me = await connect();
});
after(() => mf?.dispose());

/* Who gets in */
test('without a token there is only a pointer to the sign-in', async () => {
  for (const t of [null, 'x', 'a:b:c']) {
    const r = await rpc(t, 'tools/list'); assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  assert.equal((await http(`/mcp?access_token=${me.access_token}`, { method: 'POST' })).status, 401);
});
test('discovery says what Claude needs, and open registration is off', async () => {
  const m = await (await http('/.well-known/oauth-authorization-server')).json();
  assert.equal(m.client_id_metadata_document_supported, true); assert.ok(m.token_endpoint_auth_methods_supported.includes('none'));
  assert.deepEqual(m.code_challenge_methods_supported, ['S256']); assert.equal(m.registration_endpoint, undefined);
  assert.equal((await (await http('/.well-known/oauth-protected-resource/mcp')).json()).resource, `${base}/mcp`);
});
test('a stranger\'s Google account is refused', async () => {
  const s = await signIn(STRANGER);
  assert.equal(s.done.status, 403); assert.equal(s.done.headers.get('location'), null);
});
test('sign-ins can only be sent to Claude', async () => {
  const r = await http(authorizeUrl(pkce().challenge, { redirect_uri: 'https://evil.example/cb' }));
  assert.equal(r.status, 403); assert.equal(r.headers.get('location'), null);
  assert.equal((await http(authorizeUrl(pkce().challenge, { redirect_uri: 'https://other.example/cb' }))).status, 400);
});
test('the consent page cannot be framed, forged or injected into', async () => {
  const { consent, html, post } = await toGoogle(pkce().challenge);
  assert.equal(consent.headers.get('x-frame-options'), 'DENY'); assert.match(consent.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.ok(!html.includes('Claude <b>'));
  assert.equal((await post('')).status, 400);
});
test('the Google step works only once, in the same browser, with the same state', async () => {
  const s = await signIn();
  assert.equal((await http(s.back, { headers: { cookie: s.jar } })).status, 400);
  const { challenge } = pkce(), step = await toGoogle(challenge), go = await step.post(), state = new URL(go.headers.get('location')).searchParams.get('state');
  assert.equal((await http(`/callback?state=${state}&code=c`)).status, 400);
  assert.equal((await http('/callback?state=other&code=c', { headers: { cookie: [...step.jar, ...cookiesOf(go)].join('; ') } })).status, 400);
  me = await connect(); // connecting again replaced the earlier connection
});
test('Claude gets its own state back, and a code works once and only with its verifier', async () => {
  const s = await signIn(), to = new URL(s.done.headers.get('location'));
  assert.equal(to.origin + to.pathname, CALLBACK); assert.equal(to.searchParams.get('state'), 'claude-state'); assert.equal(to.searchParams.get('iss'), base);
  const ask = v => token({ grant_type: 'authorization_code', code: to.searchParams.get('code'), redirect_uri: CALLBACK, code_verifier: v });
  assert.equal((await ask(pkce().verifier)).status, 400);
  me = await connect();
  assert.equal((await token({ grant_type: 'authorization_code', code: me.code, redirect_uri: CALLBACK, code_verifier: me.verifier })).status, 400);
  me = await connect();
});
test('nothing readable is stored', async () => {
  const kv = await mf.getKVNamespace('OAUTH_KV'); let all = '';
  for (const { name } of (await kv.list()).keys) all += name + await kv.get(name);
  for (const secret of [...seenTokens.filter(t => t !== uid), me.access_token, me.refresh_token, OWNER]) assert.ok(!all.includes(secret));
});
test('renewing works, and connecting again ends the old connection', async () => {
  const r = await token({ grant_type: 'refresh_token', refresh_token: me.refresh_token }); assert.equal(r.status, 200);
  const old = (await r.json()).access_token; assert.equal((await rpc(old, 'tools/list')).status, 200);
  me = await connect();
  assert.equal((await rpc(old, 'tools/list')).status, 401);
});

/* What it can do */
test('the official MCP client works with it, in the older and the newer version', async () => {
  for (const mode of ['legacy', { pin: '2026-07-28' }]) {
    const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { fetch: (u, i) => fetch(u, i), requestInit: { headers: { authorization: `Bearer ${me.access_token}` } } }));
    assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['list_tasks', 'get_task', 'add_task', 'update_task', 'move_task']);
    const r = await client.callTool({ name: 'list_tasks', arguments: {} }); assert.equal(JSON.parse(r.content[0].text).total, 2);
    assert.ok((await client.callTool({ name: 'add_task', arguments: { title: '' } })).isError);
    await client.close();
  }
});
test('malformed requests are refused', async () => {
  const raw = (b, h = {}) => http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${me.access_token}`, 'content-type': 'application/json', ...h }, body: b });
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  for (const [b, h, status] of [['{', {}, 400], ['[]', {}, 400], [ping, { 'content-type': 'text/plain' }, 415], [ping, { origin: 'https://evil.example' }, 403], [ping, { origin: 'https://claude.ai.evil.example' }, 403],
    [JSON.stringify({ x: 'y'.repeat(70000) }), {}, 413], [ping, { 'mcp-protocol-version': '2099-01-01' }, 400], ['{"jsonrpc":"2.0","method":"notifications/initialized"}', {}, 202], [ping, { origin: 'https://claude.ai' }, 200]]) assert.equal((await raw(b, h)).status, status, b.slice(0, 60) + JSON.stringify(h));
  assert.equal((await http('/mcp', { headers: { authorization: `Bearer ${me.access_token}` } })).status, 405);
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const h = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'list_tasks' };
  assert.equal((await body(await rpc(me.access_token, 'tools/call', { _meta, name: 'add_task', arguments: { title: 'x' } }, h))).error.code, -32020);
});
test('listing shows open tasks only, without notes', async () => {
  const r = await call(me.access_token, 'list_tasks');
  assert.deepEqual(r.data.tasks.map(t => t.id).sort(), ['a', 'a1']);
  assert.ok(!/private notes|secret note/.test(r.text));
  assert.deepEqual((await call(me.access_token, 'list_tasks', { due_to: '2026-12-31', section: 'work' })).data.tasks.map(t => t.id), ['a']);
});
test('an added task is stored exactly as the planner stores one', async () => {
  const seq = await getSeq(), r = await call(me.access_token, 'add_task', { title: ' Call the bank ', section: 'work', priority: 'high', due_date: '2026-12-31' });
  const s = await stored(r.data.id);
  assert.equal(s.task.title, 'Call the bank'); assert.equal(s.task.sortOrder, 1);
  assert.equal(await getSeq(), seq + 1); assert.equal(Number(s.fields.seq.integerValue), seq + 1); assert.ok(s.fields.at.timestampValue);
  // Run the planner's own code on it: it must not see anything to repair or upload again.
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8'), cut = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
  const same = vm.runInNewContext(`${cut('const SCHEMA_VERSION', 'function normalizeRoutine')}\n${cut('const stable =', 'const splitKey')}\n[stable(normalizeTask(JSON.parse(x))), stable(JSON.parse(x))]`, { x: JSON.stringify(s.task), URL, crypto });
  assert.equal(same[0], same[1]);
  const sub = await call(me.access_token, 'add_task', { title: 'sub', parent_id: 'a', section: 'personal' }); assert.equal(sub.data.section, 'work');
});
test('changing a task keeps everything else', async () => {
  await call(me.access_token, 'update_task', { id: 'a', status: 'done' });
  let t = (await stored('a')).task; assert.equal(t.status, 'done'); assert.ok(t.completedAt); assert.equal(t.notes, 'private notes'); assert.equal(t.googleId, 'g-a');
  await call(me.access_token, 'update_task', { id: 'a', status: 'todo', section: 'personal', due_date: null });
  t = (await stored('a')).task; assert.equal(t.completedAt, null); assert.equal(t.dueDate, null); assert.equal((await stored('a1')).task.section, 'personal');
});
test('all details can be read and edited, and very long notes are never cut', async () => {
  assert.equal((await call(me.access_token, 'get_task', { id: 'a' })).data.notes, 'private notes');
  await call(me.access_token, 'update_task', { id: 'a', notes: 'private notes\nmore', blocked_by: 'bank', waiting_on: 'Sam', follow_up_date: '2027-01-05' });
  const t = (await stored('a')).task; assert.deepEqual([t.notes, t.blockedBy, t.waitingOn, t.followUpDate], ['private notes\nmore', 'bank', 'Sam', '2027-01-05']);
  assert.deepEqual(t.waits, [{ for: 'Sam', since: new Date().toISOString().slice(0, 10) }]); // for the weekly review
  await put('tasksById', 'long', task('long', { notes: 'n'.repeat(20001), deletedAt: null }));
  assert.equal((await call(me.access_token, 'get_task', { id: 'long' })).data.notes_cut, true);
  assert.ok((await call(me.access_token, 'update_task', { id: 'long', notes: 'x' })).error);
  await put('tasksById', 'long', task('long', { deletedAt: '2026-12-02T00:00:00.000Z' }));
});
test('links between tasks can be read and changed, survive other edits, and never form a circle', async () => {
  for (const k of ['x', 'y', 'z']) await put('tasksById', k, task(k, { section: 'personal', sortOrder: 50, blockedBy: k === 'y' ? 'old text' : '', color: 'blue', ...(k === 'y' ? { dependsOn: ['x'] } : {}) }));
  await put('tasksById', 'x1', task('x1', { section: 'personal', parentId: 'x' }));
  const read = async id => (await call(me.access_token, 'get_task', { id })).data, edit = a => call(me.access_token, 'update_task', a);
  let y = await read('y'); assert.equal(y.blocked_by, 'old text'); assert.deepEqual(y.done_first, [{ id: 'x', title: 'x', status: 'todo' }]);
  assert.deepEqual((await read('x')).unlocks.map(t => t.id), ['y']);
  await edit({ id: 'y', blocked_by: 'new text', priority: 'high' });
  y = (await stored('y')).task; assert.deepEqual([y.dependsOn, y.blockedBy, y.color], [['x'], 'new text', 'blue']);
  assert.ok(!(await edit({ id: 'z', add_done_first: 'y' })).error); assert.deepEqual((await stored('z')).task.dependsOn, ['y']);
  const seq = await getSeq();
  for (const a of [{ id: 'x', add_done_first: 'z' }, { id: 'x1', add_done_first: 'y' }, { id: 'x1', add_done_first: 'x' }, { id: 'x', add_done_first: 'x' }, { id: 'x', add_done_first: 'nope' }]) assert.ok((await edit(a)).error, JSON.stringify(a));
  assert.ok((await call(me.access_token, 'move_task', { id: 'x', parent_id: 'y' })).error); assert.equal(await getSeq(), seq);
  await edit({ id: 'z', remove_done_first: 'y' }); assert.ok(!('dependsOn' in (await stored('z')).task));
  for (const k of ['x', 'y', 'z', 'x1']) await put('tasksById', k, task(k, { deletedAt: '2026-12-02T00:00:00.000Z' }));
});
test('tasks can be reorganized, and the planner itself agrees with the result', async () => {
  for (const [i, k] of ['p', 'q', 'r'].entries()) await put('tasksById', k, task(k, { section: 'personal', sortOrder: 10 + i }));
  await put('tasksById', 'p1', task('p1', { section: 'personal', parentId: 'p' }));
  const move = async a => { const r = await call(me.access_token, 'move_task', a); assert.ok(!r.error, r.text); return r.data; };
  const rows = async section => (await call(me.access_token, 'list_tasks', { section, order: 'planner', limit: 200 })).data.tasks.map(t => t.id).filter(k => /^[pqr]1?$/.test(k));
  await move({ id: 'r', before_id: 'q' }); assert.deepEqual(await rows('personal'), ['p', 'p1', 'r', 'q']);
  assert.equal((await stored('q')).task.updatedAt, '2026-12-01T00:00:00.000Z'); // neighbours are untouched
  await move({ id: 'p', after_id: 'q' }); assert.deepEqual(await rows('personal'), ['r', 'q', 'p', 'p1']);
  await move({ id: 'p', parent_id: 'q' }); assert.deepEqual(await rows('personal'), ['r', 'q', 'p', 'p1']); assert.equal((await stored('p')).task.parentId, 'q');
  await move({ id: 'q', section: 'work' }); assert.deepEqual(await rows('work'), ['q', 'p', 'p1']); assert.equal((await stored('p1')).task.section, 'work');
  await move({ id: 'p', section: 'inbox' }); const t = (await stored('p')).task; assert.deepEqual([t.parentId, t.section, t.googleId, t.notes], [null, 'inbox', 'g-p', 'private notes']);
  for (const k of ['q', 'r']) await put('tasksById', k, task(k, { section: 'inbox', sortOrder: 5 })); // equal numbers leave no room between
  await move({ id: 'p', before_id: 'r' }); assert.deepEqual(await rows('inbox'), ['q', 'p', 'p1', 'r']);
  assert.deepEqual((await call(me.access_token, 'list_tasks', { order: 'planner', section: 'inbox', offset: 1, limit: 1 })).data.tasks.length, 1);
  // The planner's own repair step finds nothing wrong with the tree.
  const all = {}; for (const k of ['p', 'p1', 'q', 'r', 'a', 'a1']) all[k] = (await stored(k)).task;
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8'), at = html.indexOf('function repairTree'), src = html.slice(at, html.indexOf('\n}', at) + 2);
  assert.equal(vm.runInNewContext(`${src}; const t = JSON.parse(x); repairTree(t); JSON.stringify(t)`, { x: JSON.stringify(all) }), JSON.stringify(all));
});
test('bad input and hidden tasks are refused, and nothing is saved', async () => {
  const seq = await getSeq();
  for (const [n, a] of [['add_task', { title: '  ' }], ['add_task', { title: 'x', due_date: '2026-02-30' }], ['add_task', { title: 'x', section: 'tasks' }], ['add_task', { title: 'x', googleId: 'y' }], ['add_task', { title: 5 }], ['add_task', { title: 'x', notes: 'n'.repeat(5001) }], ['list_tasks', { limit: 1.5 }], ['list_tasks', []],
    ['update_task', { id: 'a' }], ['update_task', { id: 'gone', title: 'x' }], ['update_task', { id: 'gone1', title: 'x' }], ['update_task', { id: '../n', title: 'x' }], ['update_task', { id: 'a1', section: 'work' }], ['move_task', { id: 'a' }], ['move_task', { id: 'a', section: 'work', parent_id: 'a1' }], ['move_task', { id: 'a', parent_id: 'a' }], ['move_task', { id: 'a', parent_id: 'a1' }], ['move_task', { id: 'a', before_id: 'a1' }], ['move_task', { id: 'a', parent_id: 'gone' }], ['get_task', { id: 'gone' }], ['delete_task', { id: 'a' }]]) {
    const b = await body(await rpc(me.access_token, 'tools/call', { name: n, arguments: a })); assert.ok(b.error || b.result.isError, `${n} ${JSON.stringify(a)}`);
  }
  assert.equal(await getSeq(), seq);
});
test('a change made on another device at the same moment is not lost', async () => {
  const seq = await getSeq();
  beforeCommit = async () => { await put('tasksById', 'a', { ...(await stored('a')).task, title: 'renamed on the phone' }, seq + 1); await setSeq(seq + 1); };
  await call(me.access_token, 'update_task', { id: 'a', priority: 'low' });
  const t = (await stored('a')).task; assert.equal(t.title, 'renamed on the phone'); assert.equal(t.priority, 'low'); assert.equal(await getSeq(), seq + 2);
});
test('when Google ends the sign-in, Claude is told to reconnect and no details leak', async () => {
  refreshDown = true;
  const r = await call(me.access_token, 'list_tasks'); refreshDown = false;
  assert.ok(r.error); assert.match(r.text, /connect the planner connector again/); assert.ok(!r.text.includes('secret-detail'));
});

test('the copy of trackTask is the same as on the website', () => {
  const cut = path => { const src = readFileSync(new URL(path, import.meta.url), 'utf8'), at = src.indexOf('function trackTask('); return src.slice(at, src.indexOf('\n}', at) + 2); };
  assert.ok(cut('../../index.html').length > 500); assert.equal(cut('../src/tasks.js'), cut('../../index.html'));
});
