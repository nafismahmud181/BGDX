// One-time production setup (safe to re-run): BGD MART workspace, sheet link, first admin account.
// Writes generated secrets to app/.secrets.env (git-ignored).
import fs from 'node:fs';
import crypto from 'node:crypto';
const file = new URL('../.secrets.env', import.meta.url);
const env = Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const U = env.SUPABASE_URL, K = env.SUPABASE_SERVICE_ROLE_KEY;
const call = (p, o = {}) => fetch(U + p, { ...o, headers: { apikey: K, Authorization: 'Bearer ' + K, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(o.headers || {}) } }).then(async r => ({ status: r.status, data: await r.json().catch(() => null) }));
const save = (k, v) => { env[k] = v; fs.writeFileSync(file, Object.entries(env).map(([a, b]) => a + '=' + b).join('\n') + '\n'); };

const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbxxqxmWfOAsfbaCzViyK2iNVZP2Nn3pBNwkSpc4Ang3PRnBjmDFLfn_cfNG1b_gmxIRrg/exec';

let ws = env.BGDMART_WS;
if (!ws) {
  ws = (await call('/rest/v1/workspaces', { method: 'POST', body: JSON.stringify({ name: 'BGD MART', id_prefix: 'A', timezone: 'Asia/Dhaka', reminder_hour: 9 }) })).data[0].id;
  save('BGDMART_WS', ws);
}
console.log('workspace BGD MART:', ws);

if (!env.SHEET_SYNC_SECRET) save('SHEET_SYNC_SECRET', crypto.randomBytes(32).toString('base64url'));
const link = await call('/rest/v1/rpc/admin_link_sheet', { method: 'POST', body: JSON.stringify({ p_workspace: ws, p_url: APPS_SCRIPT_URL, p_secret: env.SHEET_SYNC_SECRET, p_mode: 'two_way' }) });
console.log('sheet link (two-way):', link.status === 204 ? 'ok' : JSON.stringify(link.data));

await call('/rest/v1/owners', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates' }, body: JSON.stringify({ workspace_id: ws, name: 'Nafis', sort: 0 }) });
const existing = (await call(`/rest/v1/members?select=user_id&workspace_id=eq.${ws}&username=eq.nafis`)).data;
if (!existing.length) {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ', a = 'abcdefghijkmnpqrstuvwxyz', d = '23456789', all = A + a + d;
  const pw = A[crypto.randomInt(A.length)] + a[crypto.randomInt(a.length)] + d[crypto.randomInt(d.length)] + Array.from({ length: 13 }, () => all[crypto.randomInt(all.length)]).join('');
  const u = await call('/auth/v1/admin/users', { method: 'POST', body: JSON.stringify({ email: 'nafis@users.bgdx.app', password: pw, email_confirm: true, user_metadata: { username: 'nafis' } }) });
  if (!u.data?.id) throw new Error('create user: ' + JSON.stringify(u.data));
  const m = await call('/rest/v1/members', { method: 'POST', body: JSON.stringify({ workspace_id: ws, user_id: u.data.id, username: 'nafis', owner_name: 'Nafis', role: 'admin' }) });
  if (m.status >= 300) throw new Error('member: ' + JSON.stringify(m.data));
  save('NAFIS_INITIAL_PASSWORD', pw);
  console.log('admin account created: username nafis (password saved in app/.secrets.env as NAFIS_INITIAL_PASSWORD)');
} else console.log('admin account nafis already exists');
