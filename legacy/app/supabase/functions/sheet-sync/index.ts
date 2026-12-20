// Google Sheet ⇄ database bridge. Called by the sheet's Apps Script with a shared secret (no user login).
//   ping      { secret }                                   → { ok, workspace, mode }
//   edit      { secret, source: 'sheet'|'legacy', tasks }  → apply edited rows; returns assigned IDs for new rows
//   reconcile { secret, owners, tasks }                    → apply newer sheet rows, return every database task
// Task shape (same as the sheet code): { id, title, domain, owner, status, pri, costReq, cost, due, start, end,
//   notes, subs, pr, branch, upd (ms), updBy, ref? }
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type SheetTask = Record<string, unknown>;

const toRow = (t: SheetTask) => ({
  aid: String(t.id ?? '').trim(), ref: t.ref ?? null,
  title: String(t.title ?? ''), domain: String(t.domain ?? ''), owner: String(t.owner ?? ''), status: String(t.status ?? 'Backlog'),
  priority: Number.isInteger(t.pri) ? t.pri : 4, cost_required: !!t.costReq,
  cost: t.cost === '' || t.cost == null || isNaN(Number(t.cost)) ? '' : String(t.cost),
  due: t.due || '', start_date: t.start || '', end_date: t.end || '', notes: String(t.notes ?? ''),
  checklist: Array.isArray(t.subs) ? t.subs : [], pr: String(t.pr ?? ''), branch: String(t.branch ?? ''),
  updated_at: new Date(Number(t.upd) > 0 ? Number(t.upd) : Date.now()).toISOString(), updated_by: String(t.updBy ?? ''),
});
const fromRow = (r: Record<string, any>) => ({
  id: r.aid, title: r.title, domain: r.domain, owner: r.owner, status: r.status, pri: r.priority, costReq: r.cost_required,
  cost: r.cost == null ? '' : Number(r.cost), due: r.due || '', start: r.start_date || '', end: r.end_date || '', notes: r.notes,
  subs: r.checklist || [], pr: r.pr, branch: r.branch, upd: Date.parse(r.updated_at), updBy: r.updated_by,
});

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only' });
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return json(400, { ok: false, error: 'Invalid JSON' }); }
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

  const secret = String(body.secret ?? '');
  if (secret.length < 24) return json(401, { ok: false, error: 'auth' });
  const { data: link } = await db.rpc('sheet_link_for_secret', { p_secret: secret }).maybeSingle();
  if (!link) return json(401, { ok: false, error: 'auth' });
  const ws = (link as any).workspace_id as string, mode = (link as any).mode as string;
  const tasks: SheetTask[] = Array.isArray(body.tasks) ? body.tasks.slice(0, 5000) : [];

  if (body.action === 'ping') {
    const { data: w } = await db.from('workspaces').select('name').eq('id', ws).single();
    return json(200, { ok: true, workspace: w?.name, mode });
  }

  if (body.action === 'edit') {
    const source = body.source === 'legacy' ? 'legacy' : 'sheet';
    if (mode === 'read_only' && source === 'sheet') {
      // Sheet is a read-only copy: send back the database version so the sheet reverts the edit.
      const aids = tasks.map(t => String(t.id ?? '')).filter(Boolean);
      const { data } = await db.from('tasks').select('*').eq('workspace_id', ws).in('aid', aids.length ? aids : ['-']);
      return json(200, { ok: true, readOnly: true, tasks: (data ?? []).map(fromRow) });
    }
    const rows = tasks.map(toRow).filter(r => r.aid || r.title.trim());
    if (!rows.length) return json(200, { ok: true, results: [] });
    const { data, error } = await db.rpc('sheet_apply', { p_workspace: ws, p_source: source, p_tasks: rows });
    if (error) return json(500, { ok: false, error: error.message });
    const results = (data ?? []).map((r: any) => ({ aid: r.aid, ref: r.ref == null ? null : Number(r.ref) }));
    return json(200, { ok: true, results });
  }

  if (body.action === 'reconcile') {
    const owners = (Array.isArray(body.owners) ? body.owners : []).map((n: unknown) => String(n).trim()).filter(Boolean);
    if (owners.length) await db.rpc('sheet_add_owners', { p_workspace: ws, p_names: owners });
    let results: unknown = [];
    if (mode === 'two_way') {
      const rows = tasks.map(toRow).filter(r => r.aid || r.title.trim());
      if (rows.length) {
        const { data, error } = await db.rpc('sheet_apply', { p_workspace: ws, p_source: 'reconcile', p_tasks: rows });
        if (error) return json(500, { ok: false, error: error.message });
        results = data;
      }
    }
    const { data: all, error: e2 } = await db.from('tasks').select('*').eq('workspace_id', ws).order('aid');
    if (e2) return json(500, { ok: false, error: e2.message });
    return json(200, { ok: true, mode, results, tasks: (all ?? []).map(fromRow) });
  }

  return json(400, { ok: false, error: 'Unknown action' });
});
