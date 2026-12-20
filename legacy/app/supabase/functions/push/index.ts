// Delivers one notification (inbox row) as a push to the recipients' devices via Firebase Cloud Messaging.
// Called by the database trigger on inbox inserts, authenticated with the x-bgdx-secret header.
// Secrets: PUSH_SECRET (matches private.config push_secret), FCM_SERVICE_ACCOUNT (Firebase service-account JSON).
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const b64url = (buf: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof buf === 'string' ? new TextEncoder().encode(buf) : new Uint8Array(buf as ArrayBuffer);
  let s = ''; bytes.forEach(b => s += String.fromCharCode(b));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

let cached: { token: string; exp: number } | null = null;
async function fcmToken(sa: { client_email: string; private_key: string }) {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
    b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + b64url(sig) }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('FCM auth failed: ' + JSON.stringify(j));
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return cached.token;
}

Deno.serve(async (req) => {
  const expected = Deno.env.get('PUSH_SECRET');
  if (!expected || req.headers.get('x-bgdx-secret') !== expected) return json(401, { ok: false, error: 'auth' });
  const { id } = await req.json().catch(() => ({ id: null }));
  if (!id) return json(400, { ok: false, error: 'id required' });

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  const { data: n } = await db.from('inbox').select('id, title, body, link, kind, task_id').eq('id', id).maybeSingle();
  if (!n) return json(404, { ok: false, error: 'not found' });
  const { data: targets, error } = await db.rpc('push_targets', { p_inbox: id });
  if (error) return json(500, { ok: false, error: error.message });
  if (!targets?.length) return json(200, { ok: true, sent: 0 });

  const raw = Deno.env.get('FCM_SERVICE_ACCOUNT');
  if (!raw) return json(200, { ok: true, sent: 0, note: 'FCM_SERVICE_ACCOUNT not set' });
  const sa = JSON.parse(raw), token = await fcmToken(sa);
  const tag = n.kind === 'daily' ? 'daily' : (n.link || String(n.id)) + (n.kind === 'blocked' || n.kind === 'closed' ? '-' + n.kind : '');
  const endpoint = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;

  const results = await Promise.all(targets.map(async (d: { token: string; platform: string; app_url: string }) => {
    const message: Record<string, unknown> = { token: d.token, notification: { title: n.title, body: n.body }, data: { url: n.link || '', tag } };
    if (d.platform === 'android') message.android = { priority: 'high', notification: { tag } };
    else {
      const wp: Record<string, any> = { headers: { Urgency: 'high' }, notification: { tag, renotify: true } };
      if (d.app_url) { wp.fcm_options = { link: d.app_url + (n.link || '') }; wp.notification.icon = d.app_url.replace(/[^/]*$/, '') + 'icon-192.png'; }
      message.webpush = wp;
    }
    const r = await fetch(endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) });
    const txt = await r.text();
    const dead = r.status === 404 || /UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT.*token/i.test(txt);
    return { token: d.token, ok: r.ok, dead, status: r.status, txt: r.ok ? '' : txt.slice(0, 300) };
  }));
  const dead = results.filter(r => r.dead).map(r => r.token);
  if (dead.length) await db.from('devices').delete().in('token', dead);
  const failed = results.filter(r => !r.ok && !r.dead);
  if (failed.length) console.error('FCM errors', JSON.stringify(failed));
  return json(200, { ok: true, sent: results.filter(r => r.ok).length, removed: dead.length, failed: failed.length });
});
