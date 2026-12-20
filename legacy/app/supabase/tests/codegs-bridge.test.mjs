// Runs the real backend/Code.gs in Node with a mock spreadsheet, talking to the real Supabase sheet-sync function.
// Run: node supabase/tests/codegs-bridge.test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const env = Object.fromEntries(fs.readFileSync(new URL('../../.secrets.env', import.meta.url), 'utf8').split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const U = env.SUPABASE_URL, K = env.SUPABASE_SERVICE_ROLE_KEY;
let pass = 0, fail = 0; const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(c ? '  ✓' : '  ✗', n, c ? '' : x); };
const svc = (p, o = {}) => fetch(U + p, { ...o, headers: { apikey: K, Authorization: 'Bearer ' + K, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(o.headers || {}) } }).then(async r => ({ status: r.status, data: await r.json().catch(() => null) }));

// ── mock spreadsheet ──
class Sheet {
  constructor(name, rows) { this.name = name; this.rows = rows; }
  getName() { return this.name; }
  getLastRow() { let n = this.rows.length; while (n > 0 && this.rows[n - 1].every(v => v === '' || v == null)) n--; return n; }
  getLastColumn() { return Math.max(0, ...this.rows.map(r => { let n = r.length; while (n > 0 && (r[n - 1] === '' || r[n - 1] == null)) n--; return n; })); }
  getRange(r, c, nr = 1, nc = 1) {
    const sh = this;
    if (typeof r === 'string') { const m = /^([A-Z])(\d+):[A-Z](\d+)$/.exec(r); c = m[1].charCodeAt(0) - 64; nr = +m[3] - +m[2] + 1; nc = 1; r = +m[2]; }
    const ensure = () => { while (sh.rows.length < r + nr - 1) sh.rows.push([]); for (let i = 0; i < nr; i++) { const row = sh.rows[r - 1 + i]; while (row.length < c + nc - 1) row.push(''); } };
    return {
      getValues() { ensure(); return Array.from({ length: nr }, (_, i) => sh.rows[r - 1 + i].slice(c - 1, c - 1 + nc)); },
      getValue() { ensure(); return sh.rows[r - 1][c - 1]; },
      setValues(v) { ensure(); v.forEach((row, i) => row.forEach((x, j) => { sh.rows[r - 1 + i][c - 1 + j] = x; })); },
      setValue(x) { ensure(); sh.rows[r - 1][c - 1] = x; },
      moveTo() {},
    };
  }
  appendRow(row) { this.rows.splice(this.getLastRow(), 0, row.slice()); }
  deleteRow(i) { this.rows.splice(i - 1, 1); }
  deleteRows(i, n) { this.rows.splice(i - 1, n); }
  hideSheet() {}
}
const head = ['AID', 'Title', 'Domain', 'Ownership', 'Status', 'Priority', 'Cost Required?', 'Tentative Cost', 'Due Date', 'Actual Start', 'Actual End', 'Note'];
const t0 = Date.now() - 3600_000;
const sheets = {
  Actions: new Sheet('Actions', [head.slice(),
    ['A-001', 'Branding guidelines', 'Business Analysis', 'Sahadat', 'Closed', 'Highest', 'NO', '', new Date('2026-11-01'), '', '', ''],
    ['A-032', 'Website Launch Readiness', 'Technology', 'Nafis', 'In Progress', 'Highest', 'NO', '', new Date('2026-11-13'), '', '', 'go-live'],
    ['A-012', 'Sim cards', 'Management', 'Hamim', 'Backlog', 'Low', 'YES', 2000, '', '', '', ''],
    ['', 'Typed by hand, no ID yet', 'Operations', 'Sabbir', 'Backlog', '', '', '', '', '', '', ''],
  ]),
  Data: new Sheet('Data', [['', 'Owners'], ['', 'Nafis'], ['', 'Sabbir'], ['', 'Hamim'], ['', 'Sahadat'], ['', 'C-Suite']]),
};
const book = { getSheetByName: n => sheets[n] || null, insertSheet: n => (sheets[n] = new Sheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Dhaka', toast() {} };
const props = {};
const triggers = [];
const fmtDate = (d, tz, f) => { const x = new Date(d.getTime() + 6 * 3600_000); return x.toISOString().slice(0, 10); };
const ctx = {
  console, Object, JSON, Date, Math, String, Number, Array, isNaN,
  SpreadsheetApp: { openById: () => book, getActiveSpreadsheet: () => book, getActive: () => null, flush() {} },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; } }) },
  ContentService: { createTextOutput: s => ({ s, setMimeType() { return this; } }), MimeType: { JSON: 'json' } },
  CacheService: { getScriptCache: () => ({ get() { return null; }, put() {} }) },
  Utilities: { formatDate: fmtDate },
  Logger: { log: m => console.log('    [log]', m) },
  ScriptApp: {
    getProjectTriggers: () => triggers.map(f => ({ getHandlerFunction: () => f })), deleteTrigger() {},
    newTrigger: f => { const b = { forSpreadsheet: () => b, onEdit: () => b, timeBased: () => b, everyMinutes: () => b, everyDays: () => b, atHour: () => b, create: () => triggers.push(f) }; return b; },
  },
  UrlFetchApp: {
    fetch: (url, o) => {
      const out = execFileSync('curl', ['-s', '-X', 'POST', url, '-H', 'Content-Type: application/json', '--data-binary', '@-', '-w', '\n%{http_code}'], { input: o.payload, encoding: 'utf8' });
      const i = out.lastIndexOf('\n'); const text = out.slice(0, i), code = +out.slice(i + 1);
      return { getContentText: () => text, getResponseCode: () => code };
    },
    fetchAll: r => r.map(() => ({ getResponseCode: () => 200, getContentText: () => '{}' })),
  },
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('../../../backend/Code.gs', import.meta.url), 'utf8'), ctx);
const rowOf = aid => sheets.Actions.rows.find(r => r[0] === aid);
const col = name => sheets.Actions.rows[0].indexOf(name);

const secret = 'bridge-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
let ws;
try {
  ws = (await svc('/rest/v1/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Bridge test' }) })).data[0].id;
  await svc('/rest/v1/rpc/admin_link_sheet', { method: 'POST', body: JSON.stringify({ p_workspace: ws, p_url: 'https://example.invalid/exec', p_secret: secret }) });
  props.SYNC_SECRET = secret;
  props.BGDX_KEYS = JSON.stringify({ Sabbir: 'sabbir-key-123' });

  console.log('setupSync (first import)');
  ctx.setupSync();
  ok(triggers.includes('onSheetEdit') && triggers.includes('reconcile'), 'edit trigger and 10-minute trigger created');
  let dbt = (await svc(`/rest/v1/tasks?select=aid,title,owner,status,priority,cost,due,notes&workspace_id=eq.${ws}&order=aid`)).data;
  ok(dbt.length === 4, 'all 4 sheet rows imported into the database', JSON.stringify(dbt));
  const a032 = dbt.find(t => t.aid === 'A-032');
  ok(a032 && a032.priority === 0 && a032.due === '2026-11-13' && a032.notes === 'go-live', 'fields imported correctly (priority, due date, notes)', JSON.stringify(a032));
  ok(dbt.find(t => t.aid === 'A-012')?.cost === 2000, 'cost imported');
  ok(sheets.Actions.rows[4][0] === 'A-033', 'row typed without an ID got A-033 written back into the sheet', sheets.Actions.rows[4][0]);
  const owners = (await svc(`/rest/v1/owners?select=name&workspace_id=eq.${ws}&order=sort`)).data.map(o => o.name).join();
  ok(owners === 'Nafis,Sabbir,Hamim,Sahadat,C-Suite', 'owner list copied from the Data tab', owners);

  console.log('person edits the sheet');
  rowOf('A-012')[col('Status')] = 'Blocked';
  const r = sheets.Actions.rows.indexOf(rowOf('A-012')) + 1;
  ctx.onSheetEdit({ range: { getSheet: () => sheets.Actions, getRow: () => r, getLastRow: () => r, getColumn: () => 5, getLastColumn: () => 5 } });
  const s012 = (await svc(`/rest/v1/tasks?select=status,updated_by&workspace_id=eq.${ws}&aid=eq.A-012`)).data[0];
  ok(s012.status === 'Blocked' && s012.updated_by === 'Sheet', 'sheet edit reached the database instantly', JSON.stringify(s012));
  const blocked = (await svc(`/rest/v1/inbox?select=kind&workspace_id=eq.${ws}&kind=eq.blocked`)).data;
  ok(blocked.length === 1, 'sheet edit to Blocked creates the admin alert');
  sheets.Actions.rows.push(['', 'Brand new row from sheet', 'Marketing', 'Nafis', 'Backlog', 'Medium', '', '', '', '', '', '']);
  const nr = sheets.Actions.rows.length;
  ctx.onSheetEdit({ range: { getSheet: () => sheets.Actions, getRow: () => nr, getLastRow: () => nr, getColumn: () => 2, getLastColumn: () => 2 } });
  ok(sheets.Actions.rows[nr - 1][0] === 'A-034', 'new row typed in the sheet gets A-034 from the database', sheets.Actions.rows[nr - 1][0]);

  console.log('new app changes a task → sheet');
  const upd = (await svc(`/rest/v1/tasks?workspace_id=eq.${ws}&aid=eq.A-032`, { method: 'PATCH', body: JSON.stringify({ status: 'Closed', end_date: '2026-11-08', updated_at: new Date().toISOString(), updated_by: 'Nafis' }) })).data[0];
  const res = JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action: 'db_change', secret, op: 'UPDATE', task: upd }) } }).s);
  ok(res.ok && rowOf('A-032')[col('Status')] === 'Closed', 'database change written into the sheet row', JSON.stringify(res));
  ok(JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action: 'db_change', secret: 'nope', op: 'UPDATE', task: upd }) } }).s).error === 'auth', 'database webhook with a wrong secret is refused');
  const stale = { ...upd, status: 'Backlog', updated_at: new Date(Date.now() - 86400_000).toISOString() };
  ctx.doPost({ postData: { contents: JSON.stringify({ action: 'db_change', secret, op: 'UPDATE', task: stale }) } });
  ok(rowOf('A-032')[col('Status')] === 'Closed', 'an older database message arriving late does not overwrite the sheet');

  console.log('old app still works and is forwarded');
  const old = JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ key: 'sabbir-key-123', action: 'sync', ops: [{ op: 'upsert', task: { id: 'A-033', title: 'Typed by hand, no ID yet', domain: 'Operations', owner: 'Sabbir', status: 'In Progress', pri: 2, costReq: false, cost: '', due: '', start: '', end: '', notes: 'from old app', subs: [], pr: '', branch: '', upd: Date.now() } }] }) } }).s);
  ok(old.ok && old.tasks.some(t => t.id === 'A-033' && t.status === 'In Progress'), 'old app sync still works');
  const f033 = (await svc(`/rest/v1/tasks?select=status,notes&workspace_id=eq.${ws}&aid=eq.A-033`)).data[0];
  ok(f033.status === 'In Progress' && f033.notes === 'from old app', 'old-app edit forwarded to the database', JSON.stringify(f033));

  console.log('reconcile again');
  ctx.reconcile();
  dbt = (await svc(`/rest/v1/tasks?select=aid&workspace_id=eq.${ws}`)).data;
  ok(dbt.length === 5 && sheets.Actions.getLastRow() === 6, 'second reconcile changes nothing and creates no duplicates', `${dbt.length} db / ${sheets.Actions.getLastRow() - 1} sheet`);
} catch (e) { fail++; console.error('ERROR', e.stack || e.message); }
finally {
  if (ws) await svc(`/rest/v1/workspaces?id=eq.${ws}`, { method: 'DELETE' });
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
}
