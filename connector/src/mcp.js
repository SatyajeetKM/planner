/* The Model Context Protocol, which is how Claude talks to a connector. Only the few parts this connector needs, written out
   here instead of using the official package, because that one needs more computing time per request than Cloudflare's free
   plan allows. It speaks the 2026-07-28 version and the older ones that start with "initialize". */
import { PlannerError } from './firebase.js';
import { INSTRUCTIONS, TOOLS } from './tasks.js';

const MODERN = '2026-07-28', OLDER = ['2025-11-25', '2025-06-18', '2025-03-26'];
const INFO = { name: 'planner', title: 'Planner', version: '1.0.0' };
const META = 'io.modelcontextprotocol/';
const MAX_BODY = 64 * 1024;
const ORIGIN = /^https:\/\/([a-z0-9-]+\.)*(claude\.ai|claude\.com|anthropic\.com)$/;

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (id, code, message, status = 200, data) => reply({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }, status);

/* Checking arguments against the small part of JSON Schema that tasks.js uses. Returns the cleaned values or throws. */
function checkValue(name, v, s) {
  const bad = why => { throw new PlannerError(`${name}: ${why}`); };
  if (v === null && [s.type].flat().includes('null')) return null;
  const type = [s.type].flat()[0];
  if (type === 'integer' ? !Number.isInteger(v) : typeof v !== type) bad(`must be ${type === 'integer' ? 'a whole number' : `a ${type}`}`);
  if (type === 'integer' && (v < s.minimum || v > s.maximum)) bad(`must be from ${s.minimum} to ${s.maximum}`);
  if (type !== 'string') return v;
  if (s.enum && !s.enum.includes(v)) bad(`must be one of ${s.enum.join(', ')}`);
  if (s.format === 'date') {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : NaN;
    if (isNaN(d) || d.toISOString().slice(0, 10) !== v) bad('must be a real date written as YYYY-MM-DD');
  }
  if (s.minLength) v = v.trim();
  if (v.length < (s.minLength || 0)) bad('must not be empty');
  if (v.length > (s.maxLength ?? Infinity)) bad(`must be at most ${s.maxLength} characters`);
  return v;
}
export function checkArguments(schema, given = {}) {
  if (!isObject(given)) throw new PlannerError('The arguments must be an object.');
  for (const k of Object.keys(given)) if (!Object.hasOwn(schema.properties, k)) throw new PlannerError(`There is no option called ${k.slice(0, 50)}.`);
  const out = {};
  for (const [k, s] of Object.entries(schema.properties)) {
    if (given[k] !== undefined) out[k] = checkValue(k, given[k], s);
    else if (schema.required.includes(k)) throw new PlannerError(`${k} is missing.`);
    else if (s.default !== undefined) out[k] = s.default;
  }
  return out;
}

async function callTool(tool, args, user) {
  const text = (t, isError) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });
  try { return text(JSON.stringify(await tool.run(user, checkArguments(tool.inputSchema, args)))); }
  catch (e) { return text(e instanceof PlannerError ? e.message : 'Something went wrong in the planner connector.', true); }
}

export async function serveMcp(request, user) {
  const origin = request.headers.get('Origin');
  if (origin && !ORIGIN.test(origin)) return fail(null, -32600, 'This origin is not allowed.', 403);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('Content-Type') || '')) return fail(null, -32600, 'Send application/json.', 415);
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) return fail(null, -32600, 'Too large.', 413);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return fail(null, -32600, 'Too large.', 413);
  let m;
  try { m = JSON.parse(raw); } catch { return fail(null, -32700, 'Not valid JSON.', 400); }
  if (!isObject(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string' || (m.params !== undefined && !isObject(m.params))) return fail(null, -32600, 'Not a valid request.', 400);
  if (m.id === undefined) return new Response(null, { status: 202 }); // a notification; there is nothing to do for any of them
  if (typeof m.id !== 'string' && typeof m.id !== 'number') return fail(null, -32600, 'Not a valid request.', 400);

  const { id, method, params = {} } = m, header = h => request.headers.get(h), meta = params._meta;
  const asked = isObject(meta) ? meta[`${META}protocolVersion`] : undefined, version = header('MCP-Protocol-Version');
  const modern = asked !== undefined || (version !== null && !OLDER.includes(version) && method !== 'initialize');
  if (modern) {
    const wanted = asked ?? version;
    if (wanted !== MODERN) return fail(id, -32022, 'This protocol version is not supported.', 400, { supported: [MODERN], requested: String(wanted).slice(0, 50) });
    if (version !== asked && asked !== undefined) return fail(id, -32020, 'The MCP-Protocol-Version header does not match the request.', 400);
    if (asked === undefined || !isObject(meta[`${META}clientCapabilities`])) return fail(id, -32602, 'The request is missing its _meta fields.', 400);
    const named = header('Mcp-Name'), encoded = named?.match(/^=\?base64\?(.*)\?=$/);
    let name = named;
    if (encoded) try { name = new TextDecoder().decode(Uint8Array.from(atob(encoded[1]), c => c.charCodeAt(0))); } catch { name = null; }
    if (header('Mcp-Method') !== method || (method === 'tools/call' && name !== params.name)) return fail(id, -32020, 'The request headers do not match the request.', 400);
  }
  const done = (result, cached) => reply({ jsonrpc: '2.0', id, result: modern
    ? { ...result, ...(cached ? { ttlMs: 0, cacheScope: 'private' } : {}), resultType: 'complete', _meta: { [`${META}serverInfo`]: INFO } } : result });

  if (modern ? method === 'server/discover' : method === 'initialize') {
    const about = { capabilities: { tools: {} }, instructions: INSTRUCTIONS };
    return modern ? done({ supportedVersions: [MODERN], ...about }, true)
      : done({ protocolVersion: OLDER.includes(params.protocolVersion) ? params.protocolVersion : OLDER[0], serverInfo: INFO, ...about });
  }
  if (method === 'ping' && !modern) return done({});
  if (method === 'tools/list') return done({ tools: TOOLS.map(({ run, ...tool }) => tool) }, true);
  if (method === 'tools/call') {
    const tool = TOOLS.find(t => t.name === params.name);
    return tool ? done(await callTool(tool, params.arguments, user)) : fail(id, -32602, 'There is no such tool.');
  }
  return fail(id, -32601, 'Method not found', modern ? 404 : 200);
}
