/* Planner connector: lets Claude read, add, change and move tasks in the planner.
   Who gets in: Claude shows a sign-in page, you sign in with Google, and only the Google account named in the published
   Firestore rules is accepted. Sign-ins are only ever sent back to Claude's own address.
   What is stored: the sign-in, in Cloudflare KV, encrypted with a key that only Claude's token holds. */
import { AuthorizationError, CimdFetchError, OAuthProvider, authorizationErrorRedirect } from '@cloudflare/workers-oauth-provider';
import { Database, PlannerError, finishGoogleSignIn, startGoogleSignIn } from './firebase.js';
import { serveMcp } from './mcp.js';

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const STATE_COOKIE = '__Host-planner-state';
const DAY = 86400;

const escape = v => String(v).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const SAFE = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Strict-Transport-Security': 'max-age=31536000',
};
function page(body, status = 200, headers = new Headers()) {
  for (const [k, v] of Object.entries(SAFE)) headers.set(k, v);
  // No form-action: browsers apply it to the redirect to Google that follows the form.
  headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Planner connector</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:10vh auto;padding:0 1.25rem;color:#1f2430;background:#fff}h1{font-size:1.4rem}button{font:inherit;padding:.6rem 1.1rem;border-radius:.5rem;border:1px solid #8a90a0;background:#fff;color:inherit;margin-right:.5rem}button.go{background:#2f5bd7;border-color:#2f5bd7;color:#fff}@media(prefers-color-scheme:dark){body{background:#14161c;color:#e8eaf0}button{background:#14161c}}</style>
${body}</html>`, { status, headers });
}
const problem = (message, status = 400) => page(`<h1>Not connected</h1><p>${escape(message)}</p>`, status);
const redirect = (location, headers = new Headers()) => { headers.set('Location', location); headers.set('Cache-Control', 'no-store'); return new Response(null, { status: 302, headers }); };
const cookie = (value, age) => `${STATE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;

async function showConsent(request, oauth) {
  const asked = await oauth.parseAuthRequest(request);
  // Only Claude may connect. Anything else is refused here, before you are asked anything.
  if (asked.redirectUri !== CLAUDE_CALLBACK) return problem('Only Claude can use this connector.', 403);
  const who = await oauth.describeConsent(asked), consent = await oauth.beginConsent(asked);
  return page(`<h1>Connect your planner to Claude?</h1>
<p><strong>${escape(who.clientName)}</strong>${who.clientDomain ? ` (${escape(who.clientDomain)})` : ''} will be able to see your tasks and their details, add tasks, change them and reorganize them. Access is sent to <strong>${escape(who.redirectHost)}</strong>.</p>
<p>It cannot delete anything, and it cannot see your Notes tab, calendar, routines or problem log.</p>
<p>Continue only if you just pressed Connect in Claude yourself. Next, sign in with the Google account you use in the planner.</p>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(consent.handle)}">
<button class="go" name="decision" value="approve">Continue with Google</button><button name="decision" value="deny">Cancel</button></form>`, 200, consent.headers);
}
async function answerConsent(request, oauth) {
  const form = await request.formData(), handle = String(form.get('handle'));
  if (form.get('decision') !== 'approve') return new Response(null, { status: 302, headers: (await oauth.denyConsent(request, handle)).headers });
  const yes = await oauth.approveConsent(request, handle);
  const google = await startGoogleSignIn(new URL('/callback', request.url).href);
  const { state, headers } = await oauth.beginUpstream(yes.request, { data: { sessionId: google.sessionId, googleState: google.state }, headers: yes.headers });
  headers.append('Set-Cookie', cookie(state, 600));
  return redirect(google.url, headers);
}
// Google sends you back here. Firebase chose the state in the address, so ours, which ties the visit to this browser, is in a cookie.
async function finishSignIn(request, oauth) {
  const url = new URL(request.url), given = url.searchParams.get('state');
  const ours = (request.headers.get('Cookie') || '').split(/;\s*/).find(c => c.startsWith(`${STATE_COOKIE}=`))?.slice(STATE_COOKIE.length + 1);
  if (!ours || !given) return problem('This sign-in has expired or was opened in another browser. Start again from Claude.');
  const inner = new URL(url); inner.searchParams.set('state', ours);
  const { request: asked, data, headers } = await oauth.finishUpstream(new Request(inner, { headers: request.headers }));
  headers.append('Set-Cookie', cookie('', 0));
  if (given !== data.googleState) return problem('This sign-in does not match the one you started. Start again from Claude.');
  if (url.searchParams.get('error')) return redirect(authorizationErrorRedirect(asked, 'access_denied'), headers);

  const user = await finishGoogleSignIn(request.url, data.sessionId);
  // The published Firestore rules decide who the owner is, so your email is not stored in this code.
  await new Database(user.uid, user.idToken).head();
  const { redirectTo } = await oauth.completeAuthorization({
    request: asked, userId: user.uid, metadata: {}, scope: asked.scope,
    props: { uid: user.uid, refreshToken: user.refreshToken },
    revokeExistingGrants: true, // connecting again ends the earlier connection
  });
  return redirect(redirectTo, headers);
}

const pages = {
  async fetch(request, env) {
    const route = `${request.method} ${new URL(request.url).pathname}`, oauth = env.OAUTH_PROVIDER;
    try {
      if (route === 'GET /authorize') return await showConsent(request, oauth);
      if (route === 'POST /authorize') return await answerConsent(request, oauth);
      if (route === 'GET /callback') return await finishSignIn(request, oauth);
    } catch (e) {
      if (e instanceof PlannerError) return problem(e.message, 403);
      if (e instanceof CimdFetchError) return problem('Could not confirm that this request came from Claude. Try again in a moment.');
      if (e instanceof AuthorizationError) return problem('This sign-in request is not valid or has expired. Start again from Claude.');
      return problem('Something went wrong. Start again from Claude.', 500);
    }
    return new Response('Not found', { status: 404 });
  },
};

const mcp = { fetch: (request, env, ctx) => serveMcp(request, ctx.props) }; // reached only with a valid token

// The connector's own address is part of its identity and is only known once it is deployed, so it is taken from the request.
const providers = new Map();
function providerFor(origin) {
  if (!providers.has(origin)) providers.set(origin, new OAuthProvider({
    apiRoute: '/mcp', apiHandler: mcp, defaultHandler: pages,
    authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token',
    clientIdMetadataDocumentEnabled: true, // how Claude identifies itself; open registration stays off
    scopesSupported: ['tasks', 'offline_access'], requiredScopes: ['tasks'],
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: 'Planner' },
    accessTokenTTL: 3600, refreshTokenTTL: 30 * DAY, refreshTokenIdleTTL: 30 * DAY, // unused for 30 days: sign in again
    onError() {},
  }));
  return providers.get(origin);
}
export default {
  fetch(request, env, ctx) { return providerFor(new URL(request.url).origin).fetch(request, env, ctx); },
};
