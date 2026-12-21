/**
 * The proof behind QuR Tag's core claim: a finder can message the owner from the tag's
 * page with no app and no account, and neither side sees the other's email, phone number
 * or address. The Company OS runs it on the commit production runs (its live-checks job)
 * and reads the report it writes to $COS_PROOF_FILE; a claim whose proof fails or goes
 * stale is paused in the company's marketing until it passes again.
 *
 *   bash scripts/proofs/run.sh
 *
 * Three parts, each reported on its own:
 *
 * - local: the whole loop on a private copy of the database. The Company OS starts a
 *   throwaway Supabase Postgres for the run and hands its socket folder (COS_DB_HOST)
 *   and password (COS_DB_PASSWORD); this applies db/ in the rollout's own order (read
 *   from scripts/qurtag/run-local.sh, so a new rollout step is never missed), runs the
 *   four server functions in this process, and goes through it as people do: an owner
 *   signs up and makes a tag, a finder with no account opens it and sends a note, the
 *   owner's inbox has it, the owner replies, the finder reads the reply. Every answer
 *   either side gets is searched for the other's details.
 *
 * - production: read-only. The tag page on the live site serves the app, the app it
 *   serves calls the finder routes, and those routes answer on the live site as the code
 *   says: an unknown tag is "not registered" (a read, with scan off, so nothing is
 *   recorded) and an empty note is refused before the database is touched. Nothing is
 *   created on the live site and no real person's data is read.
 *
 * - production-e2e: the loop on the live site, only with a tag and an owner account the
 *   company owns (QURTAG_PROOF_TAG, QURTAG_PROOF_OWNER_EMAIL, QURTAG_PROOF_OWNER_PASSWORD).
 *   Without them it is reported as skipped, never faked.
 *
 * It never reaches any host but the live site; the Company OS runs the project's install first.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CAPABILITY = 'finder-message';
type Outcome = 'passed' | 'failed' | 'skipped';
const report: { capability: string; part: string; outcome: Outcome; evidence: string }[] = [];
const say = (part: string, outcome: Outcome, evidence: string) => {
  report.push({ capability: CAPABILITY, part, outcome, evidence: evidence.slice(0, 900) });
  console.log(`${outcome === 'passed' ? 'ok  ' : outcome === 'skipped' ? 'skip' : 'FAIL'} ${part}: ${evidence}`);
};

/** A check that stops its part at the first failure, with what failed. */
class Fail extends Error {}
function must(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Fail(what);
}

const TAG_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const randomTag = () => Array.from(randomBytes(12), (b) => TAG_CHARS[b % TAG_CHARS.length]).join('');

// ---------------------------------------------------------------- a person's requests

type Handler = (r: Request) => Promise<Response>;
type Answer = { status: number; json: any; text: string };

class Person {
  cookie = '';
  pass: string | null = null;
  constructor(
    readonly send: (url: string, init: RequestInit) => Promise<Response>,
    readonly base: string,
    readonly origin: string,
    readonly ip: string,
  ) {}
  async req(p: string, { method = 'GET', body, headers = {} }: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
    const r = await this.send(`${this.base}${p}`, {
      method,
      redirect: 'manual',
      headers: {
        origin: this.origin,
        'x-forwarded-for': this.ip,
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(this.pass ? { authorization: `Bearer ${this.pass}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const c of r.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(';');
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (name.includes('qurtag.')) {
        const others = this.cookie.split('; ').filter((x) => x && !x.startsWith(`${name}=`));
        this.cookie = [...others, ...(value ? [`${name}=${value}`] : [])].join('; ');
      }
    }
    const text = await r.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not json */
    }
    return { status: r.status, json, text };
  }
  data(p: string, opts: { method?: string; body?: unknown } = {}) {
    return this.req(`/api/data${p}`, { ...opts, headers: { 'accept-profile': 'qurtag', 'content-profile': 'qurtag' } });
  }
  view(tag: string, token?: string | null, scan = false) {
    return this.req('/api/fn/finder-view', { method: 'POST', body: { tag, ...(token ? { token } : {}), scan } });
  }
  note(tag: string, token: string | null, body: string) {
    return this.req('/api/fn/finder-send', { method: 'POST', body: { tag, ...(token ? { token } : {}), body } });
  }
}

// ---------------------------------------------------------------- local: the private copy

/** The rollout's order of db/ files and the logins step, as scripts/qurtag/run-local.sh applies them. */
function rolloutSteps(): { file?: string; as: 'platform' | 'admin'; logins?: true }[] {
  const out: { file?: string; as: 'platform' | 'admin'; logins?: true }[] = [];
  for (const line of readFileSync(path.join(root, 'scripts/qurtag/run-local.sh'), 'utf8').split('\n')) {
    const f = /^psql "\$(PLATFORM|ADMIN)" .* -f (\S+)\s*$/.exec(line);
    if (f) out.push({ file: f[2], as: f[1] === 'PLATFORM' ? 'platform' : 'admin' });
    else if (/^\s*node scripts\/qurtag\/apply-logins\.mjs\s*$/.test(line)) out.push({ as: 'admin', logins: true });
  }
  return out;
}

async function local(): Promise<void> {
  const dir = process.env.COS_DB_HOST;
  const pw = process.env.COS_DB_PASSWORD;
  if (!dir || !pw) return say('local', 'failed', 'no private database was given to the check (COS_DB_HOST and COS_DB_PASSWORD are not set)');
  const url = (user: string, password: string) => `postgres://${user}:${encodeURIComponent(password)}@/postgres?host=${encodeURIComponent(dir)}`;
  const admin = url('postgres', pw);
  const steps = rolloutSteps();
  must(steps.length >= 10 && steps.some((s) => s.logins), `the rollout order could not be read from scripts/qurtag/run-local.sh (${steps.length} steps)`);
  const secret = () => randomBytes(24).toString('hex');
  const AUTH_PW = secret(), DATA_PW = secret(), SERVER_PW = secret();
  for (const s of steps) {
    if (s.logins) {
      Object.assign(process.env, { ADMIN: admin, AUTH_PW, DATA_PW, SERVER_PW, FACTORY_TOKEN: secret() });
      await import(path.join(root, 'scripts/qurtag/apply-logins.mjs'));
      continue;
    }
    const c = new pg.Client({ connectionString: s.as === 'platform' ? url('supabase_admin', pw) : admin });
    await c.connect();
    try {
      const text = readFileSync(path.join(root, s.file!), 'utf8');
      await c.query(s.as === 'admin' ? `begin;\n${text}\n;commit;` : text);
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw new Fail(`${s.file} did not apply: ${(e as Error).message}`);
    } finally {
      await c.end();
    }
  }

  // The server functions, as production runs them, in this process: email off, no scheduler secret, so nothing leaves it.
  const ORIGIN = 'http://localhost:5173';
  Object.assign(process.env, {
    QURTAG_AUTH_URL: ORIGIN,
    QURTAG_DATABASE_URL: url('qurtag_auth', AUTH_PW),
    QURTAG_DATABASE_URL_DATA: url('qurtag_authenticator', DATA_PW),
    QURTAG_DATABASE_URL_SERVER: url('qurtag_server', SERVER_PW),
    QURTAG_AUTH_SECRET: randomBytes(32).toString('hex'),
  });
  for (const k of ['CRON_SECRET', 'RESEND_API_KEY', 'QURTAG_RESEND_API_KEY']) delete process.env[k];
  const mounts: [string, Record<string, unknown>][] = [
    ['/api/auth', await import(path.join(root, 'api/auth/index.ts'))],
    ['/api/data', await import(path.join(root, 'api/data/index.ts'))],
    ['/api/fn', await import(path.join(root, 'api/fn/index.ts'))],
  ];
  const inProcess = async (u: string, init: RequestInit): Promise<Response> => {
    const at = new URL(u);
    const m = mounts.find(([prefix]) => at.pathname === prefix || at.pathname.startsWith(`${prefix}/`));
    const h = m?.[1][init.method ?? 'GET'] as Handler | undefined;
    if (!h) return new Response(null, { status: m ? 405 : 404 });
    return h(new Request(u, init));
  };
  const person = (ip: string) => new Person(inProcess, ORIGIN, ORIGIN, ip);

  const OWNER_EMAIL = `owner-${randomBytes(4).toString('hex')}@example.com`;
  const OWNER_NAME = 'Olive Proofowner';
  const owner = person('10.9.0.1');
  const up = await owner.req('/api/auth/sign-up/email', { method: 'POST', body: { email: OWNER_EMAIL, password: `pw ${secret()}`, name: OWNER_NAME, callbackURL: '/app' } });
  must(up.status === 200, `the owner could not sign up (${up.status})`);
  const pass = await owner.req('/api/auth/token');
  owner.pass = pass.json?.token ?? null;
  must(owner.pass, `the owner got no data pass (${pass.status})`);
  const made = await owner.data('/rpc/create_item', { method: 'POST', body: { p_name: 'Blue water bottle', p_reward_text: 'Coffee on me' } });
  const tag = made.json?.public_id as string | undefined;
  must(made.status === 200 && tag && /^[2-9A-HJ-NP-Za-km-z]{12}$/.test(tag), `the owner's item made no tag (${made.status})`);

  // The finder: no account, no cookie, no pass.
  const finder = person('10.9.0.2');
  const seen = await finder.view(tag, null, true);
  must(seen.status === 200 && seen.json?.item?.name === 'Blue water bottle', `the tag's page did not show the item to a finder (${seen.status})`);
  const keys = Object.keys(seen.json.item).sort().join(',');
  must(keys === 'lost,name,paused,photo,reward_text', `the tag's page shows more than the item card: ${keys}`);
  must(!seen.text.includes(OWNER_EMAIL) && !seen.text.includes('Proofowner'), "the tag's page shows the owner's email or name");
  const NOTE = `Found your bottle at the gym, left it at the front desk. ${randomBytes(3).toString('hex')}`;
  const sent = await finder.note(tag, null, NOTE);
  const token = sent.json?.token as string | undefined;
  must(sent.status === 200 && token, `the finder's note was not taken (${sent.status} ${sent.json?.message ?? ''})`);
  must(!finder.cookie && !finder.pass, 'the finder was given an account or a sign-in to send a note');

  // The owner's inbox.
  const threads = await owner.data('/threads?select=*');
  must(threads.status === 200 && Array.isArray(threads.json) && threads.json.length === 1, `the owner's inbox did not have the conversation (${threads.status})`);
  const thread = threads.json[0];
  must(!('finder_token_sha256' in thread), "the owner's inbox carries the finder's conversation key");
  const msgs = await owner.data(`/messages?select=*&thread_id=eq.${thread.id}`);
  must(msgs.status === 200 && msgs.json?.some?.((m: any) => m.body === NOTE && m.sender_kind === 'finder'), `the finder's note did not reach the owner (${msgs.status})`);
  must(!/@|\+?\d[\d\s().-]{8,}/.test(JSON.stringify(thread).replace(/"\d{4}-\d{2}-\d{2}T[^"]*"/g, '""').replace(/"[0-9a-f-]{36}"/g, '""')), "the owner's inbox shows a finder's email or phone number");

  // The owner replies; the finder reads it on the tag's page, and sees nothing of the owner.
  const REPLY = 'Thank you! I will pick it up tonight.';
  const reply = await owner.data('/rpc/owner_reply', { method: 'POST', body: { p_thread_id: thread.id, p_body: REPLY } });
  must(reply.status === 200, `the owner could not reply (${reply.status})`);
  const back = await finder.view(tag, token);
  const said = (back.json?.thread?.messages ?? []) as { sender_kind: string; body: string }[];
  must(said.some((m) => m.sender_kind === 'owner' && m.body === REPLY), "the owner's reply did not reach the finder");
  must(!back.text.includes(OWNER_EMAIL) && !back.text.includes('Proofowner'), "the finder's conversation shows the owner's email or name");
  const stranger = await person('10.9.0.3').view(tag, randomBytes(32).toString('base64url'));
  must(stranger.status === 200 && stranger.json?.thread === null, "a guessed conversation key shows someone else's conversation");

  say('local', 'passed', `a database built from this version's ${steps.length} rollout steps; an owner signed up and made tag ${tag.slice(0, 4)}…; a finder with no account opened its page, saw only the item card, and sent a note; the note reached the owner's inbox; the owner's reply reached the finder; neither side's answers held the other's email or name, and a guessed conversation key showed nothing`);
}

// ---------------------------------------------------------------- production: read only

async function production(): Promise<void> {
  const site = (process.env.COS_SITE ?? 'https://www.qurtag.com').replace(/\/$/, '');
  const unknownTag = randomTag();
  const page = await fetch(`${site}/find/${unknownTag}`, { redirect: 'follow' });
  const html = await page.text();
  must(page.status === 200, `the tag page on the live site answered ${page.status}`);
  const live = new URL(page.url).origin;
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => new URL(m[1], live).toString());
  must(scripts.length, 'the tag page on the live site loads no app');
  // The app's own code, followed through the chunks it imports, must call both finder routes.
  const seenJs = new Set<string>();
  const queue = [...scripts];
  let found = { view: false, send: false };
  while (queue.length && seenJs.size < 40 && !(found.view && found.send)) {
    const u = queue.shift()!;
    if (seenJs.has(u) || new URL(u).origin !== live) continue;
    seenJs.add(u);
    const js = await (await fetch(u)).text();
    found = { view: found.view || js.includes('/api/fn/finder-view'), send: found.send || js.includes('/api/fn/finder-send') };
    // Vite names a chunk "assets/x.js" from the site's root and "./x.js" from the importing file; the finder's own chunks first.
    const next = [...js.matchAll(/["'`]((?:\.\/|\/)?(?:assets\/)?[\w.-]+\.js)["'`]/g)].map((m) => new URL(m[1], m[1].startsWith('assets/') ? `${live}/` : u).toString());
    queue.unshift(...next.filter((x) => /finder/i.test(x)));
    queue.push(...next.filter((x) => !/finder/i.test(x)));
  }
  must(found.view && found.send, `the live app's code does not call the finder routes (read ${seenJs.size} files)`);
  const post = (route: string, body: unknown) =>
    fetch(`${live}/api/fn/${route}`, { method: 'POST', headers: { origin: live, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const v = await post('finder-view', { tag: unknownTag, scan: false });
  const vj = (await v.json().catch(() => null)) as { message?: string } | null;
  must(v.status === 404 && vj?.message === "This tag isn't registered.", `the live finder page route answered ${v.status} for a tag that does not exist`);
  const s = await post('finder-send', { tag: unknownTag, body: '   ' });
  const sj = (await s.json().catch(() => null)) as { message?: string } | null;
  must(s.status === 400 && sj?.message === 'Write a short note first.', `the live note route answered ${s.status} for an empty note`);
  say('production', 'passed', `${new URL(live).host}'s tag page serves the app, whose code calls both finder routes (${seenJs.size} files read); the page route answers "This tag isn't registered." for a made-up tag, and the note route refuses an empty note. Nothing was created and no one's data was read`);
}

// ---------------------------------------------------------------- production-e2e: only with the company's own tag

async function productionEndToEnd(): Promise<void> {
  const tag = process.env.QURTAG_PROOF_TAG;
  const email = process.env.QURTAG_PROOF_OWNER_EMAIL;
  const password = process.env.QURTAG_PROOF_OWNER_PASSWORD;
  if (!tag || !email || !password) return say('production-e2e', 'skipped', 'no company-owned tag and owner account are set for it (QURTAG_PROOF_TAG, QURTAG_PROOF_OWNER_EMAIL, QURTAG_PROOF_OWNER_PASSWORD)');
  const site = (process.env.COS_SITE ?? 'https://www.qurtag.com').replace(/\/$/, '');
  const live = new URL((await fetch(site, { redirect: 'follow' })).url).origin;
  const person = () => new Person((u, i) => fetch(u, i), live, live, '');
  const finder = person();
  const NOTE = `Company check ${new Date().toISOString().slice(0, 16)} ${randomBytes(3).toString('hex')}: this note proves the finder loop.`;
  const sent = await finder.note(tag, null, NOTE);
  must(sent.status === 200 && sent.json?.token, `the live site did not take a finder's note on the company's tag (${sent.status})`);
  const owner = person();
  const signIn = await owner.req('/api/auth/sign-in/email', { method: 'POST', body: { email, password } });
  must(signIn.status === 200, `the company's owner account could not sign in on the live site (${signIn.status})`);
  owner.pass = (await owner.req('/api/auth/token')).json?.token ?? null;
  must(owner.pass, 'the live site gave the owner account no data pass');
  const msgs = await owner.data(`/messages?select=body,sender_kind&body=eq.${encodeURIComponent(NOTE)}`);
  must(msgs.status === 200 && msgs.json?.length === 1, `the note did not reach the company's owner inbox on the live site (${msgs.status})`);
  const back = await finder.view(tag, sent.json.token);
  must(!back.text.includes(email), "the live tag page shows the owner's email");
  say('production-e2e', 'passed', `on ${new URL(live).host}, a note sent from the company's own tag page with no account reached the company's owner inbox, and the tag page showed none of the owner's details`);
}

// ---------------------------------------------------------------- run

for (const [part, run] of [['local', local], ['production', production], ['production-e2e', productionEndToEnd]] as const) {
  try {
    await run();
  } catch (e) {
    say(part, 'failed', e instanceof Fail ? e.message : `the check stopped: ${(e as Error)?.message ?? String(e)}`);
  }
}
if (process.env.COS_PROOF_FILE) writeFileSync(process.env.COS_PROOF_FILE, JSON.stringify({ proofs: report }, null, 2));
process.exit(report.some((r) => r.outcome === 'failed') ? 1 : 0);
