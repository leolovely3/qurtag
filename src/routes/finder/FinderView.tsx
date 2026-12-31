import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { CheckCircle2, Eye, Gift, Heart, Lock, Package, PauseCircle, SearchX, TestTube2, WifiOff } from 'lucide-react';
import { buttonClasses } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/Skeleton';
import { MessageComposer } from '@/components/ui/MessageComposer';
import { ThreadView } from '@/components/ui/ThreadView';
import {
  NOTE_STARTERS,
  rememberCode,
  rememberedCode,
  rememberToken,
  rememberedToken,
  sendNote,
  shouldRecordScan,
  tokenFromHash,
  viewTag,
  type FinderView as View,
} from '@/lib/finder';
import { useAuth } from '@/lib/auth';
import { db } from '@/lib/db';
import { ReplyEmail, SaveConversation } from './FinderLoop';
import { usePoll } from '@/lib/realtime';
import { OWNER_TEST_KEY } from '@/lib/gettingStarted';
import type { Message } from '@/lib/database.types';

/**
 * The page a finder sees after scanning a tag: /find/<tag id>. No account, no app.
 *
 * It shows the finder-safe card for the item (name, photo, the owner's thank-you text,
 * whether it is lost), a box to send a note, and, once they have written, their own
 * conversation with the owner's replies. Everything comes from the server routes
 * (src/lib/finder.ts); the owner's name, email and address are never sent here.
 */
export function FinderView() {
  const { tagId = '' } = useParams();
  const [view, setView] = useState<View | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'gone' | 'offline'>('loading');
  const [code, setCode] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Set right after this browser sent a note, for the "Sent" confirmation.
  const [justSent, setJustSent] = useState(false);
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  // The owner's test view (/find/<code>#test=1): the page as a finder sees it, with no scan
  // recorded, nothing sent and no conversation started. Opened from the first-tag walkthrough
  // and the Getting started card (src/routes/app/FirstTag.tsx).
  const [testMode] = useState(() => /(?:^#|&)test=1(?:&|$)/.test(window.location.hash));

  const load = useCallback(
    async (scan: boolean, t: string | null) => {
      const r = await viewTag(tagId, t, scan);
      if (r.ok) {
        setView(r.data);
        setState('ready');
        if (testMode) {
          try {
            window.localStorage.setItem(OWNER_TEST_KEY, tagId);
          } catch {
            /* storage off: the owner can confirm the test by hand */
          }
        }
        // A remembered token that no longer opens anything (tag replaced) is forgotten.
        if (t && r.data.tokenValid === false) {
          rememberToken(tagId, null);
          setToken(null);
        }
      } else if (r.status === 404) {
        setState('missing');
      } else if (r.status === 410) {
        setState('gone');
      } else if (scan || testMode) {
        setState('offline');
      }
    },
    [tagId, testMode],
  );

  useEffect(() => {
    if (testMode) {
      void load(false, null);
      return;
    }
    // Wait to know who is looking: an owner signed in on this browser is not a finder.
    if (authLoading) return;
    let cancelled = false;
    // A saved conversation link carries the token after #; keep it and tidy the address.
    const fromLink = tokenFromHash(window.location.hash);
    if (fromLink) {
      rememberToken(tagId, fromLink);
      window.history.replaceState(null, '', window.location.pathname);
    }
    const t = fromLink ?? rememberedToken(tagId);
    setToken(t);
    setCode(t ? rememberedCode(tagId) : null);
    (async () => {
      // Row security answers only the tags of households this person belongs to.
      let ownsTag = false;
      if (user) {
        const { data } = await db.from('tags').select('id').eq('public_id', tagId).maybeSingle();
        ownsTag = !!data;
        if (ownsTag) {
          try {
            // The owner opened their own tag (for example by scanning the printed tag): a real test.
            window.localStorage.setItem(OWNER_TEST_KEY, tagId);
          } catch {
            /* storage off */
          }
        }
      }
      if (cancelled) return;
      await load(shouldRecordScan({ testMode, hasToken: !!t, ownsTag }), t);
    })();
    return () => {
      cancelled = true;
    };
    // Only the first answer about who is signed in matters for this visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tagId, load, testMode, authLoading]);

  usePoll(() => load(false, token), state === 'ready' && !!token);

  const handleSend = useCallback(
    async (body: string) => {
      setError(null);
      const r = await sendNote(tagId, token, body);
      if (!r.ok) {
        if (r.status === 404 && token) {
          // The conversation is gone from this tag; start a new one next time.
          rememberToken(tagId, null);
          setToken(null);
        }
        setError(r.message);
        throw new Error(r.message);
      }
      const next = r.data.token ?? token;
      setJustSent(true);
      if (r.data.token) {
        rememberToken(tagId, r.data.token);
        setToken(r.data.token);
      }
      if (r.data.code) {
        rememberCode(tagId, r.data.code);
        setCode(r.data.code);
      }
      await load(false, next);
    },
    [tagId, token, load],
  );

  if (state === 'loading') {
    // Shaped like the page it becomes, so nothing jumps when the tag arrives.
    return (
      <div className="flex flex-col gap-5" role="status" aria-label="Loading this tag">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-8 w-4/5" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
        <Skeleton className="h-24 w-full rounded-modal" />
        <Skeleton className="h-36 w-full rounded-modal" />
      </div>
    );
  }

  if (state === 'missing' || state === 'gone') {
    return (
      <div className="flex flex-col items-start gap-4 py-4">
        <span className="grid size-12 place-items-center rounded-modal bg-ink-100">
          <SearchX size={24} strokeWidth={1.75} className="text-ink-900" aria-hidden />
        </span>
        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-ink-900 sm:text-3xl">
          {state === 'gone' ? 'This is an old QuR Tag' : "We don't know this code"}
        </h1>
        <p className="text-base text-ink-700 text-pretty">
          {state === 'gone'
            ? 'Thank you for scanning it. Its owner switched this tag off or printed a new one, so it cannot take notes any more.'
            : 'Thank you for scanning it. This is not a QuR Tag code we know. If you typed the address, check it and try again.'}
        </p>
        <p className="text-base text-ink-700 text-pretty">
          If you have the item, you can still help. Hand it in where you found it (a front desk, staff or
          lost property), or email us at{' '}
          <a
            href="mailto:info@impactconsulting.ai?subject=I%20found%20something%20with%20a%20QuR%20Tag"
            className="font-medium text-ink-900 underline underline-offset-4"
          >
            info@impactconsulting.ai
          </a>{' '}
          with the code printed on the tag and where you found it. We will try to reach the owner.
        </p>
        <Link to="/" className={buttonClasses({ variant: 'secondary', className: 'mt-2' })}>
          What is QuR Tag?
        </Link>
      </div>
    );
  }

  if (state === 'offline' || !view) {
    return (
      <div className="flex flex-col items-start gap-4 py-4">
        <span className="grid size-12 place-items-center rounded-modal bg-ink-100">
          <WifiOff size={24} strokeWidth={1.75} className="text-ink-900" aria-hidden />
        </span>
        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-ink-900 sm:text-3xl">We couldn't load this tag</h1>
        <p className="text-base text-ink-700">Check your signal and try again.</p>
        <button
          type="button"
          onClick={() => {
            setState('loading');
            void load(true, token);
          }}
          className={buttonClasses({ variant: 'primary', className: 'mt-2' })}
        >
          Try again
        </button>
      </div>
    );
  }

  const { item, thread } = view;
  const messages: Message[] = (thread?.messages ?? []).map((m) => ({
    ...m,
    thread_id: '',
    read_by_owner_at: null,
    read_by_finder_at: null,
  }));
  const talking = !testMode && messages.length > 0;
  const closed = thread?.status === 'closed';
  const returned = thread?.status === 'reunited';
  const ownerReplied = messages.some((m) => m.sender_kind === 'owner');
  // The heading follows the latest note, so "The owner replied." goes once the finder has answered.
  const ownerSpokeLast = messages.length > 0 && messages[messages.length - 1].sender_kind === 'owner';
  const finderNotes = (thread?.messages ?? []).filter((m) => m.sender_kind === 'finder');
  const lastNoteSeen = finderNotes.length > 0 && finderNotes[finderNotes.length - 1].seen === true;

  const heading = !talking
    ? item.lost
      ? 'You found something someone is missing.'
      : 'You found something with a QuR Tag.'
    : returned
      ? 'The owner has it back.'
      : closed
        ? 'This conversation has ended.'
        : ownerSpokeLast
          ? 'The owner replied.'
          : 'Your note was sent.';
  const lead = !talking
    ? 'Tell the owner where it is. No account or app, and they will not see your phone number or email.'
    : returned
      ? 'Thank you for being kind. You helped someone get their thing back.'
      : closed
        ? 'The owner closed this conversation, so you cannot write here any more. Thank you for taking the time. If you still have the item, hand it in where you found it.'
        : 'Replies from the owner show up on this page.';

  const canSave = talking && !closed && !returned && !!token;

  const saveBlock = canSave && (
    <div key="save" className="flex flex-col gap-4">
      {(view.emailAvailable || thread?.email_on) && (
        <ReplyEmail
          tag={tagId}
          token={token!}
          on={!!thread?.email_on}
          onChange={(on) => setView((v) => (v && v.thread ? { ...v, thread: { ...v.thread, email_on: on } } : v))}
        />
      )}
      <SaveConversation tag={tagId} token={token!} code={code} />
    </div>
  );

  // One card: the item, and the owner's words under it. Kept short so the note box is on screen.
  const itemBlock = (
    <div key="item" className="rounded-modal border border-hairline bg-canvas p-4 shadow-card">
      <div className="flex items-center gap-3 ax:flex-col ax:items-start">
        {item.photo ? (
          <img src={item.photo} alt={`Photo of the ${item.name}`} className="size-[64px] shrink-0 rounded-card bg-ink-100 object-cover" />
        ) : (
          <div className="grid size-[40px] shrink-0 place-items-center rounded-card bg-ink-100 ax:hidden">
            <Package size={20} strokeWidth={1.5} className="text-muted" aria-hidden />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <p className="sr-only">The item</p>
          <h2 className="break-words text-lg font-semibold leading-snug text-ink-900 text-balance">{item.name}</h2>
        </div>
      </div>
      {item.reward_text && (
        <aside className="mt-3 flex items-start gap-2 border-t border-hairline pt-3">
          <Gift size={18} strokeWidth={1.75} className="mt-1 shrink-0 text-signal-700 ax:hidden" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="sr-only">A word from the owner</p>
            <p className="break-words text-base text-ink-900 text-pretty">{item.reward_text}</p>
            <p className="mt-0.5 text-xs text-muted">Any thank-you is between you and the owner. QuR Tag does not handle money.</p>
          </div>
        </aside>
      )}
    </div>
  );

  const conversationBlock = talking && (
    <div key="conversation" className="flex flex-col gap-3 rounded-modal border border-hairline bg-canvas p-4">
      <h2 className="text-sm font-semibold text-ink-700">Conversation</h2>
      <ThreadView messages={messages} viewerKind="finder" />
      {lastNoteSeen && (
        <p className="flex items-center justify-end gap-1.5 text-sm text-muted">
          <Eye size={14} strokeWidth={1.75} aria-hidden />
          Seen by the owner
        </p>
      )}
    </div>
  );

  const composerBlock =
    !testMode && !talking && item.paused ? (
      <div key="paused" role="status" className="flex items-start gap-3 rounded-modal border border-hairline bg-paper p-4">
        <PauseCircle size={20} strokeWidth={1.75} className="mt-0.5 shrink-0 text-ink-700" aria-hidden />
        <p className="text-base text-ink-900 text-pretty">
          The owner is not taking new notes on this tag right now. If you have the item, please hand it in where you
          found it, such as a front desk, staff or lost property.
        </p>
      </div>
    ) : testMode || closed ? null : (
      <div key="composer" className="flex flex-col gap-2">
        <MessageComposer
          label={talking ? 'Write another note' : 'Send a note to the owner'}
          placeholder={talking ? 'A short reply' : 'Where did you find it?'}
          maxLength={2000}
          rows={talking ? 3 : 2}
          starters={talking ? undefined : NOTE_STARTERS}
          onSend={handleSend}
        />
        {error && (
          <p role="alert" className="rounded-card bg-signal-50 px-4 py-3 text-sm text-signal-700">
            {error}
          </p>
        )}
      </div>
    );

  // Once the owner has replied, the reply and the box to answer it come first. Until then the
  // ways to hear about the reply (an email, the code and the private link) come first, right under
  // "Sent", above the box for another note. The keys keep a half-written note when the order changes.
  const sections = !talking
    ? [itemBlock, composerBlock]
    : ownerReplied
      ? [conversationBlock, composerBlock, saveBlock, itemBlock]
      : [saveBlock, itemBlock, conversationBlock, composerBlock];

  function leaveTest() {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate('/app', { replace: true });
  }

  return (
    <div className="flex flex-col gap-5">
      {testMode && (
        <div role="status" className="flex flex-col gap-3 rounded-modal border border-verdigris-300 bg-verdigris-50 p-4">
          <p className="flex items-start gap-2 text-base font-semibold text-ink-900">
            <TestTube2 size={18} strokeWidth={1.75} className="mt-0.5 shrink-0" aria-hidden />
            This is the page a finder sees.
          </p>
          <p className="text-sm text-ink-700 text-pretty">
            This preview was not counted as a scan, and nothing you do here is sent to you. It does not
            check your printed tag: scan the paper tag with your phone camera for that.
          </p>
          <button type="button" onClick={leaveTest} className={buttonClasses({ variant: 'primary', block: true })}>
            Done
          </button>
        </div>
      )}
      {item.lost && (
        <div className="flex items-center gap-2">
          <span className="inline-flex min-h-8 items-center gap-2 rounded-pill bg-signal-50 px-3 py-1 text-sm font-medium text-signal-700">
            <span className="size-1.5 rounded-full bg-signal-500" />
            The owner is looking for this
          </span>
        </div>
      )}

      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold leading-tight tracking-[-0.02em] text-ink-900 text-pretty sm:text-3xl">
          {heading}
        </h1>
        <p className="text-base text-ink-700 text-pretty">{lead}</p>
      </div>

      {talking && returned && (
        <div role="status" className="flex items-start gap-3 rounded-modal border border-verdigris-300 bg-verdigris-50 p-4">
          <Heart size={20} strokeWidth={1.75} className="mt-0.5 shrink-0 text-verdigris-700" aria-hidden />
          <p className="text-base text-ink-900 text-pretty">
            The owner marked it as back with them. Nothing else to do. Thank you.
          </p>
        </div>
      )}

      {talking && justSent && !closed && !returned && (
        <div role="status" className="flex flex-col gap-2 rounded-modal border border-verdigris-300 bg-verdigris-50 p-4">
          <p className="flex items-start gap-2 text-base font-semibold text-ink-900">
            <CheckCircle2 size={20} strokeWidth={1.75} className="mt-0.5 shrink-0 text-verdigris-700" aria-hidden />
            Sent. We have told the owner.
          </p>
          <p className="text-sm text-ink-700 text-pretty">
            Their reply will show up on this page. If you meet, choose a public place. Handing it to staff
            where you found it is fine too.
          </p>
        </div>
      )}

      {sections}

      <div className="flex items-start gap-3 px-1">
        <Lock size={16} strokeWidth={1.75} className="mt-0.5 shrink-0 text-muted" aria-hidden />
        <p className="text-sm text-muted text-pretty">
          The owner sees only what you write. They do not see your phone number, email or location, and
          you do not see theirs. Do not share more than you want to.{' '}
          <a
            href="mailto:info@impactconsulting.ai?subject=Problem%20with%20a%20QuR%20Tag%20page"
            className="underline underline-offset-4 hover:text-ink-900"
          >
            Report a problem with this page
          </a>
          .
        </p>
      </div>
    </div>
  );
}
