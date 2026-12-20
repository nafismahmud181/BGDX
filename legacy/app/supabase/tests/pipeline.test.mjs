// Tests sheet sync (sheet-sync function + database triggers) and the push pipeline on a throwaway workspace.
// Run: node supabase/tests/pipeline.test.mjs
import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync(new URL('../../.secrets.env', import.meta.url), 'utf8').split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const U = env.SUPABASE_URL, K = env.SUPABASE_SERVICE_ROLE_KEY;
let pass = 0, fail = 0; const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  ✓' : '  ✗', n, c ? '' : x); };
const svc = (p, o = {}) => fetch(U + p, { ...o, headers: { apikey: K, Authorization: 'Bearer ' + K, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(o.headers || {}) } }).then(async r => ({ status: r.status, data: await r.json().catch(() => null) }));
const rpc = (fn, args) => svc('/rest/v1/rpc/' + fn, { method: 'POST', body: JSON.stringify(args) });
const sync = body => fetch(U + '/functions/v1/sheet-sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, data: await r.json().catch(() => null) }));
const wait = ms => new Promise(r => setTimeout(r, ms));
const secret = 'test-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
let ws, users = [];
try {
  ws = (await svc('/rest/v1/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Pipeline test' }) })).data[0].id;
  // DB → sheet webhook target: point at the sheet-sync function itself (it answers 400 "Unknown action"), proving delivery.
  await rpc('admin_link_sheet', { p_workspace: ws, p_url: U + '/functions/v1/sheet-sync', p_secret: secret, p_mode: 'two_way' });

  console.log('sheet → database');
  ok((await sync({ action: 'ping', secret: 'wrong-secret-wrong-secret-x' })).status === 401, 'wrong secret is refused');
  const ping = await sync({ action: 'ping', secret });
  ok(ping.data?.ok && ping.data.workspace === 'Pipeline test', 'ping finds the linked workspace', JSON.stringify(ping.data));
  const now = Date.now();
  const rec = await sync({ action: 'reconcile', secret, owners: ['Nafis', 'Sabbir', 'C-Suite'], tasks: [
    { id: 'A-001', title: 'Imported one', owner: 'Sabbir', status: 'In Progress', pri: 1, due: '2026-11-10', subs: [{ t: 'x', d: true }], upd: now - 5000, updBy: 'Hamim' },
    { id: 'A-007', title: 'Imported seven', owner: 'Nafis', status: 'Backlog', pri: 4, costReq: true, cost: 2000, upd: now - 5000 },
  ] });
  ok(rec.data?.ok && rec.data.tasks.length === 2, 'initial reconcile imports sheet rows', JSON.stringify(rec.data).slice(0, 300));
  const owners = (await svc(`/rest/v1/owners?select=name&workspace_id=eq.${ws}&order=sort`)).data.map(o => o.name);
  ok(owners.join() === 'Nafis,Sabbir,C-Suite', 'owner list imported from the sheet dropdown', owners.join());
  const seq = (await svc(`/rest/v1/workspaces?select=next_seq&id=eq.${ws}`)).data[0].next_seq;
  ok(seq === 8, 'ID counter continues after the highest imported ID (next is A-008)', String(seq));
  ok((await svc(`/rest/v1/inbox?select=id&workspace_id=eq.${ws}`)).data.length === 0, 'import does not create notifications');

  const ed = await sync({ action: 'edit', secret, source: 'sheet', tasks: [{ id: 'A-001', title: 'Imported one', owner: 'Sabbir', status: 'Closed', pri: 1, upd: Date.now(), updBy: 'Sheet' }] });
  ok(ed.data?.ok, 'live sheet edit applied', JSON.stringify(ed.data));
  const st = (await svc(`/rest/v1/tasks?select=status,updated_by&workspace_id=eq.${ws}&aid=eq.A-001`)).data[0];
  ok(st.status === 'Closed' && st.updated_by === 'Sheet', 'database updated from the sheet edit', JSON.stringify(st));
  const inb = (await svc(`/rest/v1/inbox?select=kind,recipient&workspace_id=eq.${ws}`)).data;
  ok(inb.some(n => n.kind === 'closed' && n.recipient === '@admins'), 'a real sheet edit creates notifications (Task closed)', JSON.stringify(inb));
  const old = await sync({ action: 'edit', secret, source: 'sheet', tasks: [{ id: 'A-001', title: 'Imported one', owner: 'Sabbir', status: 'Backlog', pri: 1, upd: now - 60000 }] });
  ok((await svc(`/rest/v1/tasks?select=status&workspace_id=eq.${ws}&aid=eq.A-001`)).data[0].status === 'Closed', 'an older sheet version does not overwrite a newer one', JSON.stringify(old.data));
  const nw = await sync({ action: 'edit', secret, source: 'sheet', tasks: [{ id: '', ref: 12, title: 'Typed into a new row', owner: 'Nafis', status: 'Backlog', upd: Date.now() }] });
  ok(nw.data?.results?.[0]?.aid === 'A-008' && nw.data.results[0].ref === 12, 'new sheet row gets A-008 from the database (sent back for the sheet)', JSON.stringify(nw.data));
  const before = (await svc(`/rest/v1/inbox?select=id&workspace_id=eq.${ws}`)).data.length;
  await sync({ action: 'edit', secret, source: 'legacy', tasks: [{ id: 'A-007', title: 'Imported seven', owner: 'Sabbir', status: 'Blocked', pri: 0, upd: Date.now(), updBy: 'Hamim' }] });
  ok((await svc(`/rest/v1/inbox?select=id&workspace_id=eq.${ws}`)).data.length === before, 'old-app edits are saved without duplicate notifications');

  console.log('read-only mode');
  await rpc('admin_sheet_mode', { p_workspace: ws, p_mode: 'read_only' });
  const ro = await sync({ action: 'edit', secret, source: 'sheet', tasks: [{ id: 'A-007', title: 'HACKED', owner: 'Sabbir', status: 'Backlog', upd: Date.now() + 5000 }] });
  ok(ro.data?.readOnly && ro.data.tasks[0].title === 'Imported seven', 'read-only: sheet edit is refused and the database version is returned', JSON.stringify(ro.data));
  await rpc('admin_sheet_mode', { p_workspace: ws, p_mode: 'two_way' });

  console.log('database → sheet, push');
  const logBefore = (await rpc('admin_net_log', { p_limit: 1 })).data[0]?.id || 0;
  await svc(`/rest/v1/tasks?workspace_id=eq.${ws}&aid=eq.A-008`, { method: 'PATCH', body: JSON.stringify({ title: 'Changed in the app', status: 'In Progress', updated_at: new Date().toISOString(), updated_by: 'Hamim' }) });
  await wait(6000);
  const log = (await rpc('admin_net_log', { p_limit: 30 })).data.filter(r => r.id > logBefore);
  ok(log.some(r => r.status_code === 400), 'app change is delivered to the sheet webhook', JSON.stringify(log));
  ok(log.some(r => r.status_code === 200), 'notification is delivered to the push function', JSON.stringify(log));

  // push_targets picks the right devices
  const mk = async (name, role) => { const u = await svc('/auth/v1/admin/users', { method: 'POST', body: JSON.stringify({ email: `pp_${name.toLowerCase()}_${Date.now()}@users.bgdx.app`, password: 'Pipeline' + Date.now() + 'Xx', email_confirm: true }) }); users.push(u.data.id); await svc('/rest/v1/members', { method: 'POST', body: JSON.stringify({ workspace_id: ws, user_id: u.data.id, username: 'pp_' + name.toLowerCase() + Date.now(), owner_name: name, role }) }); await svc('/rest/v1/devices', { method: 'POST', body: JSON.stringify({ token: 'tok-' + name + '-' + Date.now(), user_id: u.data.id, workspace_id: ws, platform: 'web' }) }); };
  await mk('Nafis', 'admin'); await mk('Sabbir', 'member'); await mk('C-Suite', 'admin');
  const closedId = (await svc(`/rest/v1/inbox?select=id&workspace_id=eq.${ws}&kind=eq.closed`)).data[0].id;
  const tg = (await rpc('push_targets', { p_inbox: closedId })).data.map(t => t.token.split('-')[1]).sort();
  ok(tg.join() === 'C,Nafis', '"Task closed" goes to admins only (Nafis, C-Suite), not to the member', tg.join());
} catch (e) { fail++; console.error('ERROR', e.stack || e.message); }
finally {
  if (ws) await svc(`/rest/v1/workspaces?id=eq.${ws}`, { method: 'DELETE' });
  for (const id of users) await svc(`/auth/v1/admin/users/${id}`, { method: 'DELETE' });
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
}
