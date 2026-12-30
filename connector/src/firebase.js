// Talks to Google sign-in and Firestore as the signed-in person. There is no service account key anywhere:
// every read and write goes through firestore.rules, exactly like the planner website.
// These two values are the same public ones as CLOUD_CONFIG in index.html.
const API_KEY = 'AIzaSyAWVHqo20_JBgytMrd6LyllQ4WTTshODQM';
const PROJECT = 'zippy-haiku-518419-e6';

const IDENTITY = 'https://identitytoolkit.googleapis.com/v1/accounts';
const DB = `projects/${PROJECT}/databases/(default)/documents`;
const FIRESTORE = `https://firestore.googleapis.com/v1/${DB}`;

// A problem that is safe to show. Raw answers from Google are never passed on.
export class PlannerError extends Error {}
const RECONNECT = 'The planner sign-in has ended. Disconnect and connect the planner connector again in Claude\'s settings.';

async function send(url, body, headers = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch { throw new PlannerError('Could not reach Google. Try again in a moment.'); }
  return { status: res.status, ok: res.ok, data: await res.json().catch(() => null) };
}

/* Signing in. Firebase does the exchange with Google, so the Google client secret stays inside Firebase. */
export async function startGoogleSignIn(callback) {
  const r = await send(`${IDENTITY}:createAuthUri?key=${API_KEY}`, {
    providerId: 'google.com', continueUri: callback,
    oauthScope: JSON.stringify({ 'google.com': 'openid email' }), customParameter: { prompt: 'select_account' },
  });
  let url;
  try { url = new URL(r.data.authUri); } catch { /* handled below */ }
  if (!r.ok || url?.origin !== 'https://accounts.google.com' || !r.data.sessionId || !url.searchParams.get('state')) throw new PlannerError('Google sign-in could not be started.');
  return { url: url.href, sessionId: r.data.sessionId, state: url.searchParams.get('state') };
}
export async function finishGoogleSignIn(callbackUrl, sessionId) {
  const r = await send(`${IDENTITY}:signInWithIdp?key=${API_KEY}`, { requestUri: callbackUrl, sessionId, returnSecureToken: true });
  if (!r.ok || !r.data?.idToken || !r.data.refreshToken || !r.data.localId) throw new PlannerError('Google sign-in did not work. Start again from Claude.');
  return { uid: r.data.localId, idToken: r.data.idToken, refreshToken: r.data.refreshToken };
}
async function freshIdToken(refreshToken) {
  const r = await send(`https://securetoken.googleapis.com/v1/token?key=${API_KEY}`, { grant_type: 'refresh_token', refresh_token: refreshToken });
  if (r.status === 400 || r.status === 401 || r.status === 403) throw new PlannerError(RECONNECT);
  if (!r.ok || !r.data?.id_token) throw new PlannerError('Google is not answering properly. Try again in a moment.');
  return r.data.id_token;
}

/* Firestore. The layout is described in index.html under "Cloud database (Firebase)". */
export class Database {
  constructor(uid, idToken) { this.uid = uid; this.headers = { Authorization: `Bearer ${idToken}` }; }
  static async open({ uid, refreshToken }) { return new Database(uid, await freshIdToken(refreshToken)); }

  check(r) {
    if (r.ok) return r.data;
    if (r.status === 401) throw new PlannerError(RECONNECT);
    if (r.status === 403) throw new PlannerError('The planner database does not allow this Google account.');
    if (r.status === 429) throw new PlannerError('Today\'s free database limit is used up. Try again tomorrow.');
    throw new PlannerError('The planner database had a problem. Try again in a moment.');
  }
  // The counter that goes up with every change, or null if nothing was ever saved to the cloud.
  async head() {
    const r = await send(`${FIRESTORE}/planner/${encodeURIComponent(this.uid)}`, undefined, this.headers);
    if (r.status === 404) return null;
    const doc = this.check(r);
    return { seq: Number(doc.fields.seq.integerValue), updateTime: doc.updateTime };
  }
  // Only tasks are ever read. Notes, events, routines and the problem log are not.
  async tasks() {
    const rows = this.check(await send(`${FIRESTORE}/planner/${encodeURIComponent(this.uid)}:runQuery`, {
      structuredQuery: {
        from: [{ collectionId: 'items' }],
        where: { fieldFilter: { field: { fieldPath: 'c' }, op: 'EQUAL', value: { stringValue: 'tasksById' } } },
        select: { fields: ['id', 'data', 'purged'].map(fieldPath => ({ fieldPath })) },
      },
    }, this.headers));
    const out = new Map();
    for (const { document: d } of rows) {
      if (!d || d.fields.purged?.booleanValue) continue;
      const id = d.fields.id.stringValue;
      out.set(id, { ...JSON.parse(d.fields.data.stringValue), id });
    }
    return out;
  }
  // Saves tasks only if nothing else changed since head() was read. Returns false if something did.
  async save(head, tasks) {
    const seq = { integerValue: String(head.seq + 1) }, meta = `${DB}/planner/${this.uid}`;
    const r = await send(`${FIRESTORE}:commit`, {
      writes: [
        { update: { name: meta, fields: { seq } }, currentDocument: { updateTime: head.updateTime } },
        ...tasks.map(t => ({
          update: {
            name: `${meta}/items/${encodeURIComponent(`tasksById/${t.id}`)}`,
            fields: { c: { stringValue: 'tasksById' }, id: { stringValue: t.id }, data: { stringValue: JSON.stringify(t) }, purged: { booleanValue: false }, seq },
          },
          updateTransforms: [{ fieldPath: 'at', setToServerValue: 'REQUEST_TIME' }],
        })),
      ],
    }, this.headers);
    if (r.status === 409 || (r.status === 400 && r.data?.error?.status === 'FAILED_PRECONDITION')) return false;
    this.check(r);
    return true;
  }
}
