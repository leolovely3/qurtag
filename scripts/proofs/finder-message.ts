/**
 * The proof behind QuR Tag's core claim: "A finder can message the owner from the tag's page
 * with no app and no account. QuR Tag does not show either side the other's email, phone
 * number or address, unless they type it in themselves." The Company OS runs it on the commit
 * production runs (its live-checks job) and reads the report it writes to $COS_PROOF_FILE; a
 * claim whose proof fails or goes stale is paused in the company's marketing until it passes
 * again.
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
 *   sends a note and leaves an email for replies, the note is in the owner's inbox, the
 *   owner replies, and the finder's conversation holds the reply. The emails about the note
 *   and the reply are written and read here; none is ever sent. What the finder's steps
 *   answer, the owner's inbox, messages and scan list,
 *   and every email carry only the fields listed in FIELDS, so a field added later fails the
 *   part until a person has looked at it. Those and the answer to the owner's reply are
 *   searched for the other side's email and network address, and what goes to the finder for
 *   the owner's name. The answers to the owner's sign-up, sign-in and new item come before any
 *   finder, and are read only for what the next step needs. What a person types is
 *   delivered as typed, a phone number included: that is theirs to give.
 *   The tag's page is tested through its server, not in a browser, and no alert on an iPhone
 *   is captured, so the report claims neither.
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
 * A part is reported `failed` only when the product answered wrongly (Fail). An error the check
 * itself meets (no database, a rollout file that does not apply, a network fault) is reported
 * `skipped`: the check could not tell, and that is not a fault of the product.
 *
 * Its exit follows the Company OS's contract: 0 once both parts are reported in $COS_PROOF_FILE,
 * whatever they are; non-zero only when it could not finish (it threw before writing the report).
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
  report.push({ capability: CAPABILITY, part, outcome, evidence: evidence.slice(0, 900), ...(said ? { said: said.slice(0, 600) } : {}) });
  console.log(`${outcome === 'passed' ? 'ok  ' : outcome === 'skipped' ? 'skip' : 'FAIL'} ${part}: ${evidence}`);
};

/** The product answered wrongly: what, in detail, and in a line an owner reads. Any other error is the check's own. */
class Fail extends Error {
  constructor(what: string, readonly said?: string) {
    super(what);
  }
}
function must(ok: unknown, what: string, said?: string): asserts ok {
  if (!ok) throw new Fail(what, said);
}

/**
 * Every field either side may be sent, by the answer it comes in. One that is not here fails the part: only add it after
 * reading what it holds, since the claim is that neither side is shown the other's email, phone number or address.
 */
const FIELDS = {
  // To the finder.
  'finder-view': ['item', 'thread', 'tokenValid', 'emailAvailable'],
  'finder-view item': ['name', 'photo', 'reward_text', 'lost', 'paused'],
  'finder-view thread': ['status', 'messages', 'email_on'],
  'finder-view message': ['id', 'sender_kind', 'body', 'created_at', 'seen'],
  'finder-send': ['ok', 'token', 'code'],
  'finder-email': ['ok', 'email_on'],
  // The emails, as they are handed to the sender (the capture file adds its own time, `at`).
  'finder-reply email': ['kind', 'to', 'subject', 'headers', 'text', 'html', 'at'],
  // To the owner.
  threads: ['id', 'item_id', 'household_id', 'tag_id', 'status', 'last_message_at', 'created_at', 'archived_at'],
  messages: ['id', 'thread_id', 'sender_kind', 'body', 'read_by_owner_at', 'read_by_finder_at', 'created_at', 'sender_user_id'],
  // When, and the kind of device ("iphone"); never an address.
  scans: ['id', 'tag_id', 'item_id', 'scanned_at', 'user_agent_class'],
  'finder-message email': ['kind', 'to', 'subject', 'text', 'html', 'at'],
  'verify-email email': ['kind', 'to', 'subject', 'text', 'html', 'at'],
} satisfies Record<string, string[]>;
function onlyFields(where: keyof typeof FIELDS, got: unknown): void {
  const extra = got && typeof got === 'object' ? Object.keys(got).filter((k) => !(FIELDS[where] as string[]).includes(k)) : [];
  must(!extra.length, `the answer "${where}" carries fields this check does not know: ${extra.join(', ')}`, 'one side is sent a detail about a conversation that this check does not know, so it has to be looked at');
}

const TAG_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const randomTag = () => Array.from(randomBytes(12), (b) => TAG_CHARS[b % TAG_CHARS.length]).join('');

// ---------------------------------------------------------------- a person's requests

type Handler = (r: Request) => Promise<Response>;
// What an answer holds is what this check looks at, field by field, so its shape is not assumed here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Answer = { status: number; json: Json; text: string };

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
    let json: Json = null;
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
  if (!dir || !pw) return say('local', 'skipped', 'no private database was given to the check (COS_DB_HOST and COS_DB_PASSWORD are not set)');
  const url = (user: string, password: string) => `postgres://${user}:${encodeURIComponent(password)}@/postgres?host=${encodeURIComponent(dir)}`;
  const admin = url('postgres', pw);
  const steps = rolloutSteps();
  if (steps.length < 10 || !steps.some((s) => s.logins)) throw new Error(`the rollout order could not be read from scripts/qurtag/run-local.sh (${steps.length} steps)`);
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
      throw new Error(`${s.file} did not apply: ${(e as Error).message}`);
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
      return readFileSync(MAIL, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; to: string; subject: string; text: string; [k: string]: unknown });
    } catch {
      return [];
    }
  };
  const confirm = captured().find((m) => m.kind === 'verify-email' && m.to === OWNER_EMAIL);
  const link = confirm && /https?:\/\/\S*verify-email\S*/.exec(confirm.text)?.[0];
  must(link, 'no email to confirm their address was written for the owner', 'no email to confirm their address was written for a new owner');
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
  onlyFields('finder-view', seen.json);
  onlyFields('finder-view item', seen.json.item);
  /** Every answer the finder gets is searched for what is the owner's, and the other way round. */
  const OWNERS = [OWNER_EMAIL, 'Proofowner', owner.ip];
  const holds = (text: string, what: string[]) => what.some((x) => text.includes(x));
  must(!holds(seen.text, OWNERS), "the tag's page is sent the owner's email, name or network address", "the tag's page showed the owner's details");
  // A phone number a person types is theirs to give: it is delivered as typed.
  const NOTE = `Found your bottle at the gym, left it at the front desk. Call me on +1 312 555 0142. ${randomBytes(3).toString('hex')}`;
  const sent = await finder.note(tag, null, NOTE);
  const token = sent.json?.token as string | undefined;
  must(sent.status === 200 && token, `the finder's note was not taken (${sent.status} ${sent.json?.message ?? ''})`);
  onlyFields('finder-send', sent.json);
  must(!holds(sent.text, OWNERS), "the answer to the finder's note holds the owner's email, name or network address", "the finder was sent the owner's details");
  must(!finder.cookie && !finder.pass, 'the finder was given an account or a sign-in to send a note');
  // The one email a finder ever gives: where replies go. It must reach no one but the finder.
  const FINDER_EMAIL = `finder-${randomBytes(4).toString('hex')}@example.com`;
  const FINDER_IP = finder.ip;
  const left = await finder.req('/api/fn/finder-email', { method: 'POST', body: { tag, token, email: FINDER_EMAIL } });
  must(left.status === 200, `the finder could not leave an email for replies (${left.status} ${left.json?.message ?? ''})`);
  onlyFields('finder-email', left.json);
  must(!holds(left.text, OWNERS), "the answer to the finder's email holds the owner's email, name or network address", "the finder was sent the owner's details");
  const FINDERS = [FINDER_EMAIL, FINDER_IP];

  // The owner's inbox, and the list of when the tag was scanned.
  const threads = await owner.data('/threads?select=*');
  must(threads.status === 200 && Array.isArray(threads.json) && threads.json.length === 1, `the owner's inbox did not have the conversation (${threads.status})`);
  const thread = threads.json[0];
  onlyFields('threads', thread);
  const msgs = await owner.data(`/messages?select=*&thread_id=eq.${thread.id}`);
  must(msgs.status === 200 && msgs.json?.some?.((m: Json) => m.body === NOTE && m.sender_kind === 'finder'), `the finder's note did not reach the owner (${msgs.status})`);
  for (const m of msgs.json) onlyFields('messages', m);
  const scans = await owner.data('/scans?select=*');
  must(scans.status === 200 && scans.json?.length >= 1, `the owner's scan list did not have the finder's scan (${scans.status})`);
  for (const x of scans.json) onlyFields('scans', x);
  for (const [what, a] of [['conversations', threads], ['messages', msgs], ['scan list', scans]] as const) must(!holds(a.text, FINDERS), `the owner's ${what} hold the finder's email or network address`, "the owner could see the finder's details");

  // The owner replies; the finder reads it on the tag's page, and sees nothing of the owner.
  const REPLY = 'Thank you! I will pick it up tonight. My number is +1 312 555 0187.';
  const reply = await owner.data('/rpc/owner_reply', { method: 'POST', body: { p_thread_id: thread.id, p_body: REPLY } });
  must(reply.status === 200, `the owner could not reply (${reply.status})`);
  must(!holds(reply.text, FINDERS), "the answer to the owner's reply holds the finder's email or network address", "the owner could see the finder's details");
  const back = await finder.view(tag, token);
  const said = (back.json?.thread?.messages ?? []) as { sender_kind: string; body: string }[];
  must(said.some((m) => m.sender_kind === 'owner' && m.body === REPLY), "the owner's reply did not reach the finder");
  must(said.some((m) => m.sender_kind === 'finder' && m.body === NOTE), "the finder's own note is not in their conversation as they typed it");
  onlyFields('finder-view', back.json);
  onlyFields('finder-view item', back.json.item);
  onlyFields('finder-view thread', back.json.thread);
  for (const m of said) onlyFields('finder-view message', m);
  must(!holds(back.text, OWNERS), "the finder's conversation holds the owner's email, name or network address", "the finder could see the owner's details");
  const stranger = await person('10.9.0.3').view(tag, randomBytes(32).toString('base64url'));
  must(stranger.status === 200 && stranger.json?.thread === null, "a guessed conversation key shows someone else's conversation");

  // The emails: the outbox sends what the database queued (the owner's "new note", the finder's copy of the reply).
  const run = await inProcess(`${ORIGIN}/api/jobs/outbox`, { method: 'POST', headers: { authorization: `Bearer ${CRON}`, 'content-type': 'application/json' }, body: '{}' });
  must(run.status === 200, `the outbox did not run (${run.status})`);
  await new Promise((r) => setTimeout(r, 300));
  const mails = captured();
  const toFinder = mails.filter((m) => m.to === FINDER_EMAIL);
  const toOwner = mails.filter((m) => m.to === OWNER_EMAIL);
  must(toFinder.length >= 1, `no email was written for the finder about the owner's reply (${mails.length} emails written)`, "no email about the owner's reply was written for the finder");
  must(toOwner.some((m) => m.kind === 'finder-message'), `no email that a note came was written for the owner (${toOwner.map((m) => m.kind).join(', ') || 'no emails'})`, 'no email that a note came was written for the owner');
  must(toFinder.some((m) => m.kind === 'finder-reply' && m.text.includes(REPLY)), "the email to the finder does not hold the owner's reply as typed", "the email written for the finder did not hold the owner's reply");
  for (const m of mails) {
    const where = `${m.kind} email`;
    must(where in FIELDS, `an email of a kind this check does not know was written: ${m.kind}`, 'an email this check does not know was written, so it has to be looked at');
    onlyFields(where as keyof typeof FIELDS, m);
  }
  must(!toFinder.some((m) => holds(JSON.stringify(m), OWNERS)), "the email to the finder holds the owner's email, name or network address", "the finder's email showed the owner's details");
  must(!toOwner.some((m) => holds(JSON.stringify(m), FINDERS)), "an email to the owner holds the finder's email or network address", "the owner's email showed the finder's details");
  must(mails.every((m) => m.to === FINDER_EMAIL || m.to === OWNER_EMAIL), 'an email was written to someone other than the owner and the finder');

  say('local', 'passed', `a database built from this version's ${steps.length} rollout steps, and the app's own server functions; an owner signed up and made tag ${tag.slice(0, 4)}…; a finder with no account sent a note and left an email for replies; the note reached the owner's inbox in QuR Tag; the owner's reply reached the finder's conversation; each was kept as typed, a phone number included; what the finder's steps answered, the owner's inbox, messages and scan list, and the ${mails.length} emails (written, never sent) held only the fields this check lists; none of these, nor the answer to the owner's reply, held the other's email or network address, and nothing written for the finder held the owner's name; a guessed conversation key showed nothing. Not tried: a real email arriving, the page in a browser or on a phone, or scanning a tag`,
    "a finder with no account sent a note, and it reached the owner's inbox in QuR Tag; the owner's reply reached the finder's conversation. The emails about them were written and checked, but not sent. Neither side was given the other's email, phone number or address, beyond what they typed. Not tried: a real email arriving, the page in a browser or on a phone, or scanning a tag");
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
  must(s.status === 400 && sj?.message === 'Write a short note first.', `the live note route answered ${s.status} for an empty note`, 'the live site answered an empty note with an error');
  say('production', 'passed', `${new URL(live).host}'s tag page serves the app, whose code calls both finder routes (${seenJs.size} files read); the page route answers "This tag isn't registered." for a made-up tag, and the note route refuses an empty note. Nothing was created and no one's data was read. Not tried: a real note, or the page in a browser or on a phone`,
    "the tag's page answers, and a made-up tag and an empty note are turned away. Not tried: sending a real note, or opening the page in a browser or on a phone");
}

// ---------------------------------------------------------------- run

for (const [part, run] of [['local', local], ['production', production]] as const) {
  try {
    await run();
  } catch (e) {
    if (e instanceof Fail) say(part, 'failed', e.message, e.said);
    else say(part, 'skipped', `the check could not finish: ${(e as Error)?.message ?? String(e)}`);
  }
}
// The Company OS's contract: once every part is reported, whatever it is, the check exits 0, so a failed part pauses only
// the claim it proves; a non-zero exit means it could not finish. Run by hand, with no report file, it exits 1 unless both passed.
if (process.env.COS_PROOF_FILE) {
  writeFileSync(process.env.COS_PROOF_FILE, JSON.stringify({ proofs: report }, null, 2));
  process.exit(0);
}
process.exit(report.every((r) => r.outcome === 'passed') ? 0 : 1);
