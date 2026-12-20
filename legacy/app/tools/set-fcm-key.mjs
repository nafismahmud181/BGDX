// Run once (by you): creates a Firebase service-account key and stores it as the Supabase secret FCM_SERVICE_ACCOUNT.
// The key is written to a temp file only for the upload, then deleted.
// Usage (from E:\BGDX\app):  node tools/set-fcm-key.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const PROJECT = 'bgdx-bgdmart', SUPABASE_REF = 'tcggmvwplynvxspdrpwy';
const require = createRequire(import.meta.url);
const ftLib = path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'firebase-tools', 'lib');
const auth = require(path.join(ftLib, 'auth.js'));

const acct = auth.getGlobalDefaultAccount();
if (!acct) throw new Error('Run "firebase login" first.');
const tok = (await auth.getAccessToken(acct.tokens.refresh_token, [])).access_token;
const call = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(j.error || j)}`); return j;
};
const list = await call('GET', `https://iam.googleapis.com/v1/projects/${PROJECT}/serviceAccounts`);
const sa = (list.accounts || []).find(a => a.email.startsWith('firebase-adminsdk'));
if (!sa) throw new Error('No firebase-adminsdk service account in ' + PROJECT);
const key = await call('POST', `https://iam.googleapis.com/v1/${sa.name}/keys`, {});
const json = Buffer.from(key.privateKeyData, 'base64').toString('utf8');
JSON.parse(json);
const tmp = path.join(os.tmpdir(), 'bgdx-fcm-' + Date.now() + '.env');
try {
  fs.writeFileSync(tmp, 'FCM_SERVICE_ACCOUNT=' + JSON.stringify(JSON.parse(json)) + '\n', { mode: 0o600 });
  execFileSync('supabase', ['secrets', 'set', '--env-file', tmp, '--project-ref', SUPABASE_REF], { stdio: 'inherit', shell: true });
  console.log('Done: Supabase can now send push notifications (' + sa.email + ').');
} finally { fs.rmSync(tmp, { force: true }); }
