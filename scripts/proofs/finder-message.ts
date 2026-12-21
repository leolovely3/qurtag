/**
 * The proof behind QuR Tag's core claim: a finder can message the owner from the tag's
 * page with no app and no account, and neither side sees the other's email, phone number
 * or address. The Company OS runs it on the commit production runs (its live-checks job)
 * and reads the report it writes to $COS_PROOF_FILE; a claim whose proof fails or goes
 * stale is paused in the company's marketing until it passes again.
 *
 *   bash scripts/proofs/run.sh
 *
 * Two parts, each reported on its own, with a line for the owner (`said`) and the detail
 * (`evidence`):
 *
 * - local: the whole loop on a private copy of the database. The Company OS starts a
 *   throwaway Supabase Postgres for the run and hands its socket folder (COS_DB_HOST)
 *   and password (COS_DB_PASSWORD); this applies db/ in the rollout's own order (read
 *   from scripts/qurtag/run-local.sh, so a new rollout step is never missed), runs the
 *   three server functions the loop uses and the outbox in this process, with email
 *   captured to a file in the run's own folder (nothing is sent), and goes through it as
 *   people do: an owner signs up and makes a tag, a finder with no account opens it,
 *   sends a note and leaves an email for replies, the owner's inbox has the note, the
 *   owner replies, the finder reads the reply on the page and is emailed it. Every
 *   answer either side gets, and every email, is searched for the other's details.
 *   QuR Tag stores no phone number or postal address (db/), so neither can be shown.
 *
 * - production: read-only. The tag page on the live site serves the app, the app it
 *   serves calls the finder routes, and those routes answer on the live site as the code
 *   says: an unknown tag is "not registered" (a read, with scan off, so nothing is
 *   recorded) and an empty note is refused before the database is touched. Nothing is
 *   created on the live site and no real person's data is read.
 *
 * Nothing in this check sends, creates or signs in to anything on the live site. A run of
 * the loop on production would need a company-owned account and tag, and its own clean-up:
 * that is a decision of its own, never a switch here.
 *
 * Its exit follows the Company OS's contract: 0 once both parts are reported in $COS_PROOF_FILE,
 * passed or failed; non-zero only when it could not finish (it threw before writing the report).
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
const report: { capability: string; part: string; outcome: Outcome; evidence: string; said?: string }[] = [];
const say = (part: string, outcome: Outcome, evidence: string, said?: string) => {
  report.push({ capability: CAPABILITY, part, outcome, evidence: evidence.slice(0, 900), ...(said ? { said: said.slice(0, 300) } : {}) });
  console.log(`${outcome === 'passed' ? 'ok  ' : outcome === 'skipped' ? 'skip' : 'FAIL'} ${part}: ${evidence}`);
};

/** A check that stops its part at the first failure: what failed in detail, and in a line an owner reads. */
class Fail extends Error {
  constructor(what: string, readonly said?: string) {
    super(what);
  }
}
function must(ok: unknown, what: string, said?: string): asserts ok {
  if (!ok) throw new Fail(what, said);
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
  // Email is captured to a file in the run's own folder, never sent: so the emails each side gets can be read.
  for (const k of ['RESEND_API_KEY', 'QURTAG_RESEND_API_KEY']) delete process.env[k];
  const MAIL = path.join(process.env.TMPDIR ?? path.dirname(process.env.COS_PROOF_FILE ?? root), `proof-mail-${randomBytes(4).toString('hex')}.jsonl`);
  const CRON = randomBytes(16).toString('hex');
  Object.assign(process.env, { QURTAG_MAIL_MODE: 'capture', QURTAG_MAIL_CAPTURE_FILE: MAIL, QURTAG_FINDER_SECRET: randomBytes(32).toString('hex'), CRON_SECRET: CRON });
  const mounts: [string, Record<string, unknown>][] = [
    ['/api/auth', await import(path.join(root, 'api/auth/index.ts'))],
    ['/api/data', await import(path.join(root, 'api/data/index.ts'))],
    ['/api/fn', await import(path.join(root, 'api/fn/index.ts'))],
    ['/api/jobs', await import(path.join(root, 'api/jobs/index.ts'))],
  ];
  const inProcess = async (u: string, init: RequestInit): Promise<Response> => {
    const at = new URL(u);
    const m = mounts.find(([prefix]) => at.pathname === prefix || at.pathname.startsWith(`${prefix}/`));
    const h = m?.[1][init.method ?? 'GET'] as Handler | undefined;
    if (!h) return new Response(null, { status: m ? 405 : 404 });
    return h(new Request(u, init));
  };
  // The server's own calls to itself (the outbox nudge after a note) are answered in this process too, never on a network.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return u.startsWith(ORIGIN) ? inProcess(u, init ?? {}) : realFetch(input, init);
  }) as typeof fetch;
  const person = (ip: string) => new Person(inProcess, ORIGIN, ORIGIN, ip);

  const OWNER_EMAIL = `owner-${randomBytes(4).toString('hex')}@example.com`;
  const OWNER_NAME = 'Olive Proofowner';
  const owner = person('10.9.0.1');
  const PASSWORD = `pw ${secret()}`;
  const up = await owner.req('/api/auth/sign-up/email', { method: 'POST', body: { email: OWNER_EMAIL, password: PASSWORD, name: OWNER_NAME, callbackURL: '/app' } });
  must(up.status === 200, `the owner could not sign up (${up.status})`);
  // With email on, an owner confirms their address first, from the link in the email they were sent.
  const captured = () => {
    try {
      return readFileSync(MAIL, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; to: string; text: string; [k: string]: unknown });
    } catch {
      return [];
    }
  };
  const confirm = captured().find((m) => m.kind === 'verify-email' && m.to === OWNER_EMAIL);
  const link = confirm && /https?:\/\/\S*verify-email\S*/.exec(confirm.text)?.[0];
  must(link, 'the owner was sent no email to confirm their address', 'a new owner could not confirm their email');
  const at = new URL(link);
  const confirmed = await owner.req(`${at.pathname}${at.search}`);
  must(confirmed.status < 400, `the owner's confirm link answered ${confirmed.status}`, 'a new owner could not confirm their email');
  if (!owner.cookie) await owner.req('/api/auth/sign-in/email', { method: 'POST', body: { email: OWNER_EMAIL, password: PASSWORD } });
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
  // The one email a finder ever gives: where replies go. It must reach no one but the finder.
  const FINDER_EMAIL = `finder-${randomBytes(4).toString('hex')}@example.com`;
  const FINDER_IP = finder.ip;
  const left = await finder.req('/api/fn/finder-email', { method: 'POST', body: { tag, token, email: FINDER_EMAIL } });
  must(left.status === 200, `the finder could not leave an email for replies (${left.status} ${left.json?.message ?? ''})`);

  // The owner's inbox.
  const threads = await owner.data('/threads?select=*');
  must(threads.status === 200 && Array.isArray(threads.json) && threads.json.length === 1, `the owner's inbox did not have the conversation (${threads.status})`);
  const thread = threads.json[0];
  must(!('finder_token_sha256' in thread), "the owner's inbox carries the finder's conversation key");
  const msgs = await owner.data(`/messages?select=*&thread_id=eq.${thread.id}`);
  must(msgs.status === 200 && msgs.json?.some?.((m: any) => m.body === NOTE && m.sender_kind === 'finder'), `the finder's note did not reach the owner (${msgs.status})`);
  must(!/@|\+?\d[\d\s().-]{8,}/.test(JSON.stringify(thread).replace(/"\d{4}-\d{2}-\d{2}T[^"]*"/g, '""').replace(/"[0-9a-f-]{36}"/g, '""')), "the owner's inbox shows a finder's email or phone number");
  for (const [what, a] of [['conversations', threads], ['messages', msgs]] as const) must(!a.text.includes(FINDER_EMAIL) && !a.text.includes(FINDER_IP), `the owner's ${what} show the finder's email or network address`, "the owner could see the finder's email");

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

  // The emails: the outbox sends what the database queued (the owner's "new note", the finder's copy of the reply).
  const run = await inProcess(`${ORIGIN}/api/jobs/outbox`, { method: 'POST', headers: { authorization: `Bearer ${CRON}`, 'content-type': 'application/json' }, body: '{}' });
  must(run.status === 200, `the outbox did not run (${run.status})`);
  await new Promise((r) => setTimeout(r, 300));
  const mails = captured();
  const toFinder = mails.filter((m) => m.to === FINDER_EMAIL);
  const toOwner = mails.filter((m) => m.to === OWNER_EMAIL);
  must(toFinder.length >= 1, `the owner's reply was not emailed to the finder (${mails.length} emails captured)`, "the owner's reply did not reach the finder by email");
  must(toFinder.every((m) => !JSON.stringify(m).includes(OWNER_EMAIL) && !JSON.stringify(m).includes('Proofowner')), "the email to the finder shows the owner's email or name", "the finder's email showed the owner's details");
  must(toOwner.every((m) => !JSON.stringify(m).includes(FINDER_EMAIL) && !JSON.stringify(m).includes(FINDER_IP)), "an email to the owner shows the finder's email or network address", "the owner's email showed the finder's details");
  must(mails.every((m) => m.to === FINDER_EMAIL || m.to === OWNER_EMAIL), 'an email went to someone other than the owner and the finder');

  say('local', 'passed', `a database built from this version's ${steps.length} rollout steps; an owner signed up and made tag ${tag.slice(0, 4)}…; a finder with no account opened its page, saw only the item card, sent a note and left an email for replies; the note reached the owner's inbox; the owner's reply reached the finder on the page and by email; ${mails.length} emails were captured, not sent, and none to either side held the other's email, name or network address; neither side's answers held the other's details, and a guessed conversation key showed nothing; QuR Tag stores no phone number or postal address`,
    "an owner signed up and made a tag; a finder with no account sent a note and left an email for replies; the owner got it and replied, and the reply reached the finder; neither saw the other's email, and QuR Tag never asks for a phone number or address");
}

// ---------------------------------------------------------------- production: read only

async function production(): Promise<void> {
  const site = (process.env.COS_SITE ?? 'https://www.qurtag.com').replace(/\/$/, '');
  const unknownTag = randomTag();
  const page = await fetch(`${site}/find/${unknownTag}`, { redirect: 'follow' });
  const html = await page.text();
  must(page.status === 200, `the tag page on the live site answered ${page.status}`, "a tag's page gave an error instead of loading");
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
  must(found.view && found.send, `the live app's code does not call the finder routes (read ${seenJs.size} files)`, "the live tag page has no way to send a note");
  const post = (route: string, body: unknown) =>
    fetch(`${live}/api/fn/${route}`, { method: 'POST', headers: { origin: live, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const v = await post('finder-view', { tag: unknownTag, scan: false });
  const vj = (await v.json().catch(() => null)) as { message?: string } | null;
  must(v.status === 404 && vj?.message === "This tag isn't registered.", `the live finder page route answered ${v.status} for a tag that does not exist`, "a tag's page gave an error instead of loading");
  const s = await post('finder-send', { tag: unknownTag, body: '   ' });
  const sj = (await s.json().catch(() => null)) as { message?: string } | null;
  must(s.status === 400 && sj?.message === 'Write a short note first.', `the live note route answered ${s.status} for an empty note`, 'sending a note on the live site gave an error');
  say('production', 'passed', `${new URL(live).host}'s tag page serves the app, whose code calls both finder routes (${seenJs.size} files read); the page route answers "This tag isn't registered." for a made-up tag, and the note route refuses an empty note. Nothing was created and no one's data was read`,
    'the tag page loads, and a made-up tag and an empty note are turned away. Nothing was sent or changed');
}

// ---------------------------------------------------------------- run

for (const [part, run] of [['local', local], ['production', production]] as const) {
  try {
    await run();
  } catch (e) {
    say(part, 'failed', e instanceof Fail ? e.message : `the check stopped: ${(e as Error)?.message ?? String(e)}`, e instanceof Fail ? e.said : undefined);
  }
}
// The Company OS's contract: once every part is reported, passed or failed, the check exits 0, so a failed part pauses
// only the claim it proves; a non-zero exit means it could not finish. Run by hand, with no report file, a failure exits 1.
if (process.env.COS_PROOF_FILE) {
  writeFileSync(process.env.COS_PROOF_FILE, JSON.stringify({ proofs: report }, null, 2));
  process.exit(0);
}
process.exit(report.some((r) => r.outcome === 'failed') ? 1 : 0);
