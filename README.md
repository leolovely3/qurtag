# QuR Tag

A free QR tag, so a kind stranger can message you. Live at https://www.qurtag.com.

An owner makes an account, adds things (a water bottle, a violin case, keys; up to three on the Free
plan) and prints a QR tag for each. Someone who finds the thing scans the tag with their phone camera:
a page opens with no app and no account, shows a finder-safe card for the item, and lets
them send a note. The owner reads it in the inbox at /app and replies; the finder reads the
reply on the same tag page, or on any browser with their conversation code at `/reply`, and can ask
to be emailed when the owner replies. Neither side sees the other's email or phone number.

The landing page is at `/`, the app at `/app`, a tag's page at `/find/<tag code>`, and a tag's short address at
`/<short code>` (for example qurtag.com/k7m2p4), which sends the visitor to the same page.

Run by Impact Consulting AI LLC, a Florida limited liability company. Contact:
info@impactconsulting.ai.

## Backend

QuR Tag lives in its own schema, `qurtag`, inside the company's shared Supabase project
(ImpactConsulting, ref nqpumwrtiukrwmhvarst), the same way Apero lives in `tentables`. It
never uses Supabase Auth (`auth.users`), Supabase Storage, the `public` schema or the
project's own data API.

| Part | Where | Database login |
| --- | --- | --- |
| Schema, rules, functions | `db/qurtag.sql` | applied once as `postgres` |
| Logins and their passwords | `db/logins.sql` | applied once as `postgres` |
| Sign-in (Better Auth, email and password) | `api/auth`, `server/auth/qurtagAuth.ts` | `qurtag_auth`: the `auth_*` tables only |
| Schema, rules, functions for the Super Admin role | `db/admin.sql` | applied once as `postgres`, after the two above |
| Data API for signed-in owners (PostgREST-style) | `api/data`, `server/data/` | `qurtag_authenticator`, which can only become `qurtag_user` or `qurtag_anon` |
| Finder routes | `api/fn` (`finder-view`, `finder-send`, `finder-resume`, `finder-email`, `finder-email-stop`), `server/routes/finder.ts`, `server/routes/finderLoop.ts` | `qurtag_server`: no table rights, only the `server_*` functions |
| Outbox and scheduled jobs | `api/jobs`, `server/routes/outbox.ts`, Vercel cron every 5 minutes (outbox) and daily at 05:00 UTC | `qurtag_server` |
| Memberships: checkout, portal, family invites, Stripe and RevenueCat webhooks | `api/fn`, `server/routes/billing.ts`, `server/billing/` | `qurtag_server`: only the `server_*` functions of `db/membership.sql` and `db/family.sql` |
| iPhone alerts: register a phone, reply from a notification, send to Apple | `api/fn` (`push-register`, `push-unregister`, `push-reply`), `server/routes/push.ts`, `server/push/apns.ts`, the outbox | `qurtag_server`: only the `server_*` functions of `db/push.sql` |

Privacy by structure: a finder never reaches a table. The finder routes call
`qurtag.server_finder_view`, `server_finder_open` and `server_finder_post`, which return only
the item's name, photo, the owner's note for the finder and the lost flag, plus the finder's
own conversation when the browser holds its secret token. The database keeps only the
token's SHA-256. No policy in the schema is open to a visitor without a pass.

Email goes through Resend, called from the server. On the web a finder's note reaches the owner by email, so Settings and the
last step of the first-tag walkthrough say which address it goes to and from, and offer "Send me a test email"
(`POST /api/fn/email-test`, `server/routes/billing.ts`: signed in, only to the account's own address, 3 an hour per account
and 10 per network address); the owner's "It arrived" is kept in the browser (`src/lib/emailCheck.ts`) and Items reminds web
owners who have not confirmed. Password reset ("Forgot password?" at
`/forgot-password`, the link opens `/reset-password`) sends its email inside the request, not
through the outbox. The link works once and expires in 1 hour; a reset ends every session of
the account. Requests are limited to 3 per 5 minutes per IP address and 3 per hour per email
address, and the answer is the same whether or not the account exists. Until `RESEND_API_KEY`
is set, new accounts are confirmed at once, the forgot-password page says "We couldn't send
the email right now, please try again later", and owners read notes in the inbox (the outbox
finishes its rows unsent).

### Super admin

`db/admin.sql` (rollout step 3) adds the Super Admin role. Who is one is stored in
`qurtag.super_admins`, written only by a rollout file run by the founder
(`4-make-admin.sql`), never by the app or any request. The admin screens are at `/app/admin`
(counts, reported notes, accounts with search, an account's items and tags, switch a tag off, hide a
finder message, delete an account after typing its email) and appear only for a super
admin. Every `admin_*` function checks in the database, on every call, that the live
session belongs to a super admin, and writes the action to `qurtag.admin_audit` (who,
what, when; add-only) in the same step. Admins never see finder tokens, sign-in data or
private notes. Tested in `scripts/qurtag/e2e.test.mjs`.

### Settings (Vercel, project `qurtag`)

`QURTAG_DATABASE_URL`, `QURTAG_DATABASE_URL_DATA`, `QURTAG_DATABASE_URL_SERVER` (the three
logins on the transaction pooler), `QURTAG_DATABASE_CA_CERT`, `QURTAG_AUTH_SECRET`,
`QURTAG_AUTH_URL` (production: https://www.qurtag.com), `CRON_SECRET`. Optional: `QURTAG_FINDER_SECRET` (the key for
finders' conversation codes and emails; when it is not set, `QURTAG_AUTH_SECRET` is used, which is what production does). Values are kept in
`~/Claude/Backups/QurTag/secrets.env` on the founder's Mac. Email: `RESEND_API_KEY` (server side only) and
`QURTAG_EMAIL_FROM` (default `QuR Tag <no-reply@qurtag.com>`; the domain must be verified in
Resend). Replies go to `QURTAG_SUPPORT_EMAIL` when it is set, which is also the footer of every email to a person;
until then, to info@impactconsulting.ai. Set it to `support@qurtag.com` **only after** that address receives mail and forwards it
to info@impactconsulting.ai (qurtag.com has no mail server yet, so first add forwarding, for example Cloudflare Email Routing or
a Google Workspace alias, and send a test to it). Outlook flags a Reply-To on another domain than the From, so this is the fix for
confirmation emails landing in Junk.

### Measures (first-party, aggregate)

What people do is counted in QuR Tag's own database and nowhere else; the Privacy page promises no third-party
analytics and no tracking cookies. `db/measures.sql` (rollout step 12; undo in `db/undo-measures.sql`) adds
`threads.returned_at` (set by a trigger when the owner presses "I have it back"), `auth_users.signup_channel` (set once at
sign-up, immutable), the tables `tag_print_events` and `app_platforms` (row security on, no right for any role the app
uses; written only by `record_tag_print` and `record_app_platform`), and extends `qurtag.factory_metrics`, which the
Company OS reads, with: `returned_total`, `returned_30d`; `accounts_at_free_limit`, `accounts_over_free_limit`;
`tags_printed_total`, `accounts_that_printed`, `tags_printed_by_style` (and `tags_printed_<style>`); `scans_with_note_30d`,
`scans_without_note_30d`, `scans_no_note_rate_30d`; `signups_by_channel` (`7d` and `30d`, per channel: `signups`, `activated`);
`paid_members_total`, `paid_<plan>_<source>`; `iphone_accounts_total`, `push_enabled_accounts`, `push_opt_in_rate`.
A scan counts as followed by a note when a conversation was opened on the same tag within an hour after it (a scan carries
no visitor id by design). Print events count button presses (Print, a PDF or print-ready download), not copies.

In the app: `src/lib/measures.ts` keeps `?ch=<channel>` (else `utm_source`) in the tab's `sessionStorage` (no cookie), sends it
with the sign-up (the iPhone app uses `ios-app` when it has none), records prints and downloads from the tag page, the several-items page and the first-tag walkthrough, and
records the platform after sign-in. Every call is fire and forget. Deploy order: run rollout step 12 first, then merge: the
new site writes `signup_channel` at sign-up.

### Where each new account came from

`db/signup-source.sql` (rollout step 16; undo in `db/undo-signup-source.sql`) adds `qurtag.signup_sources`, one row per account: the five
`utm_*` tags, the referring page without its query, the first page's path (never a tag code) and the channel worked out in the app
(`src/lib/signupSource.ts`). `record_signup_source` is the only way in, for a signed-in owner, once, first touch kept, only for an account
made in the last 7 days; no role has a right on the table. `supabase/migrations/20261112130000_signup_source.sql` mirrors the file for scanners; it is not applied.

`db/factory-signup-sources.sql` (rollout step 17; undo in `db/undo-factory-signup-sources.sql`) adds `qurtag.factory_signup_sources(p_token, p_days)`, the Company OS's read of those
sources, through the data API's rpc route with its metrics token (the same guard as `factory_metrics`). It answers one row per account made in the last 1 to 90 days: the
day, `utm_source`, `utm_content` (the post), the referrer host, the channel and whether the account is ours (a test or company address). No name, email, account id or landing
path leaves it. Test: `scripts/qurtag/factory-signup-sources.test.mjs`. `supabase/migrations/20261113110000_factory_signup_sources.sql` mirrors the file for scanners; it is not applied.

`db/page-views.sql` (rollout step 18; undo in `db/undo-page-views.sql`) adds the anonymous page view counter: `qurtag.site_visits` (one number per UTC day, page route and source; no role has a
right on it), `qurtag.record_visit(p_path, p_source)` (the only way in; the data API's rpc route calls it with no pass, as `qurtag_anon`; a bad path or source is ignored, at most 5000 pairs a day)
and one more key in `qurtag.factory_metrics`, `visits`, which is how the Company OS reads it (`factory-metrics.json` `visitsSummary`). In the browser, `src/lib/visitCounter.ts` decides what is sent
(the route pattern from `src/lib/siteVisitRoutes.ts`, never a tag code or a short link; a one-word source, never the referring site; once per page per tab; nothing from crawlers or scripted browsers)
and `src/lib/siteVisits.ts` sends it from the router's root (`src/lib/useSiteVisits.tsx`). Tests: `scripts/qurtag/unit/site-visits.test.ts` and `scripts/qurtag/page-views.test.mjs`.
`supabase/migrations/20261113130000_page_views.sql` mirrors the file for scanners; it is not applied.

### Error reports (Sentry)

`src/lib/errors.ts` sends errors only, to the Sentry project `cairn`, from the website and the iPhone app: no user, cookies,
IP address, request bodies, breadcrumbs, tracing or replay, and addresses and messages are scrubbed of tag, invite and reset
codes. It stays off in automated browsers and on localhost (`src/lib/telemetryGate.ts`, copied from the Company OS template).
`VITE_SENTRY_DSN` is set in Vercel (Production). The Vercel build reads it by itself; for an iPhone build, which is built on
this Mac, pull it first: `vercel env pull .env.production.local --environment=production`, then `npm run cap:sync`. The
Privacy page names Sentry (section 7).

The rollout that creates the schema and logins in production is
`~/Claude/Rollouts/QurTag-rollout-schema` (its README lists the steps).

## Memberships (Free, Plus, Family)

| Plan | Items | People | Scan history | Price (US) |
| --- | --- | --- | --- | --- |
| Free | 3 | 1 | last 30 days | $0 |
| Plus | unlimited | 1 | all | $19 a year |
| Family | unlimited, shared | up to 5, invited by email | all | $29 a year |

The plans and prices are written once, in `server/billing/catalog.ts`, which the server and the screens
both import.

**One entitlement, three ways to pay.** The web pays through Stripe Checkout (with the customer portal to
change or cancel); the iPhone app pays through Apple's in-app purchase and the Android app through Google Play <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
Billing, both with RevenueCat in between. All end up as rows in `qurtag.subscriptions`, written only by `qurtag.server_apply_subscription` after a
webhook passed its check. `qurtag.household_plan` turns the rows and the clock into `free`, `plus` or
`family`; a membership bought either way works on both, and if someone holds two, the better plan counts.
The app never decides a plan: the screens ask `my_membership`.

- Stripe webhook `POST /api/fn/stripe-webhook`: trusted only with a valid `Stripe-Signature` (HMAC-SHA256
  with `STRIPE_WEBHOOK_SECRET`, 5 minute tolerance, constant time). The plan comes from the price that was
  paid. Events: `checkout.session.completed`, `customer.subscription.created`, `.updated`, `.deleted`.
- RevenueCat webhook `POST /api/fn/revenuecat-webhook`: trusted only with `Authorization` equal to
  `REVENUECAT_WEBHOOK_AUTH`. The account is RevenueCat's app user id, which the app sets to the QuR Tag
  account id. App Store events are recorded with provider `apple`, Google Play events with `google` <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
  (`db/google-play.sql`, rollout step 15); other stores, and products other than the two yearly ones below
  (on Google Play: their `yearly` base plan), are ignored. <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
- Idempotent: every delivery id is kept (`qurtag.billing_events`); a repeat changes nothing, and an event
  older than the one already applied to a subscription never overwrites it. A failed write answers 500 so
  the sender retries.
- The limit follows the plan: `create_item` allows 3 on Free and any number on Plus and Family.
  **Downgrading never deletes anything.** Past the limit the oldest items stay editable and the rest become
  read-only (`guard_item`, `guard_tag`): they can be read, printed and deleted, but not changed, marked
  lost or given a new tag. Finders can still scan their tags and write, and the owner can still reply.
  Upgrading, or deleting an item, makes the next oldest editable again.
- A membership counts until its period end (a cancelled one) or 2 days past it (an active one, for a late
  renewal webhook). The daily job marks lapsed ones expired.
- An account whose membership still renews cannot be deleted (the screen says to cancel first).

**Family** (`db/family.sql`): the owner invites up to 4 people from the Membership page. The invite is a
link (`/join/<token>`); the database keeps only the token's SHA-256. It works once, for the invited email
address only, and lasts 7 days. If email is not set up, the page shows the link to copy. A member joins the
owner's household, so the existing rules ("rows of a household I belong to") share items, tags, scans and
the inbox, and the finder's note email goes to everyone in the family. A member keeps their own account and
household, which the family never sees. The owner can remove members and a member can leave. When the plan
is no longer Family, members are paused (nothing is deleted) and return if it comes back.

**Settings** (Vercel, project `qurtag`, Production; none is set yet, and until they are the pricing page and
the Membership screen say "Coming soon"):

| Setting | What |
| --- | --- |
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_live_...`) |
| `STRIPE_WEBHOOK_SECRET` | the webhook endpoint's signing secret (`whsec_...`) |
| `STRIPE_PRICE_PLUS_YEARLY`, `STRIPE_PRICE_FAMILY_YEARLY` | the two yearly recurring prices (`price_...`) |
| `REVENUECAT_WEBHOOK_AUTH` | a long random string, also pasted into RevenueCat's webhook as the Authorization value |
| `VITE_REVENUECAT_IOS_API_KEY` | RevenueCat's public iOS SDK key (`appl_...`). Public. A build setting for the iPhone app (`.env.local` on the building Mac), not a Vercel one |
| `VITE_REVENUECAT_ANDROID_API_KEY` | RevenueCat's public Android SDK key (`goog_...`), from the same RevenueCat project. Public. A build setting for the Android app (`.env.local`); `npm run cap:android` refuses a bundle without it |

Optional: `QURTAG_BILLING_RATE_PER_ACCOUNT` (default 12 a minute) and `QURTAG_BILLING_RATE_PER_IP` (60).
`.env.example` lists them all.

**Stripe setup.** Make one product "QuR Tag Plus" with a yearly price of $19,
and one "QuR Tag Family" with a yearly price of $29 (both recurring, USD). Put the two price ids in the settings
above. Add a webhook endpoint `https://www.qurtag.com/api/fn/stripe-webhook` for the four events listed
above and put its signing secret in `STRIPE_WEBHOOK_SECRET`. In the customer portal settings allow
cancelling, changing the payment method and switching between the two prices.

**iPhone setup.** The two auto-renewable subscriptions are in the group "QuR Tag Membership" in App Store
Connect: `app.impactconsultingai.qurtag.plus.yearly` and `.family.yearly`
(Family Sharing off). In RevenueCat: a project with the iOS app (bundle id `app.impactconsultingai.qurtag`,
connected to App Store Connect with an In-App Purchase key), the two products, one offering holding them,
and a webhook to `https://www.qurtag.com/api/fn/revenuecat-webhook` with the Authorization value from
`REVENUECAT_WEBHOOK_AUTH`. Then build the app with the public key (`VITE_REVENUECAT_IOS_API_KEY`) and
`npm run cap:sync`. The app signs RevenueCat in with the QuR Tag account id (`src/lib/iap.ts`). It shows
Apple's own prices, a Restore purchases button, and no way to pay outside Apple.
Until the key is set in the build and RevenueCat returns offerings, the app hides every membership screen, row, prompt and
pricing link (`membershipsAvailableInApp()` in `src/lib/iap.ts`, the rule in `src/lib/membership-flag.ts`); the website is
unchanged, and `/join/<token>` still works.

**Android setup.** The same two subscriptions exist in Google Play Console with the same product ids, <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
`app.impactconsultingai.qurtag.plus.yearly` ($19) and `app.impactconsultingai.qurtag.family.yearly` ($29),
each with one auto-renewing base plan `yearly` (1 year). In RevenueCat the Android app (package
`app.impactconsultingai.qurtag`, connected to Play with a service account) has the two Play products
(`<id>:yearly`), attached to the same entitlement `member` and to the same packages `plus` and `family` of the
offering `default` as the App Store products. The Android app shows Google Play's own prices, Restore purchases <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
and Manage subscription (Google Play's subscription centre), and no way to pay outside Google Play. While Google <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
Play returns no products (the phone has no Play account, or no network) it hides memberships as the iPhone app
does, and at the item limit it says Google Play is not available right now. <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->

Database changes are the rollout files 5 (memberships), 6 (family), 15 (Google Play: `db/google-play.sql`, undo <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
`db/undo-google-play.sql`; run it before deploying the website that records Google Play events) and 11 (Free allows 3 items; it changes only `household_item_limit`, which `db/membership.sql` already holds with 3) in <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
`~/Claude/Rollouts/QurTag-rollout-schema` (copies of `db/membership.sql` and `db/family.sql`, each with an
undo). The schema comments in those two files explain every rule.

## iPhone push notifications

The iPhone app can alert the owner the moment a finder writes, and the owner can reply from the alert.
Alerts go straight from the server to Apple's push service (APNs) over HTTP/2, signed with a token made
from the company's `.p8` key. There is no Firebase and no push vendor.

| Alert | When | Default |
| --- | --- | --- |
| "Someone found your <item>" | a finder sends the first note of a conversation | on |
| "New note about your <item>" | each later note | on |
| "Your tag was scanned" | the tag page was opened and no note followed within 2 minutes; at most one an hour for each tag and person | off |

- **Time-sensitive** (breaks through a Focus) for the first two only. The iPhone app has the Push Notifications
  and Time Sensitive Notifications capabilities (`ios/App/App/App.entitlements`).
- **Reply** is a text-input action on the found and new-message categories. It is handled in the app's native
  code (`ios/App/App/QurTagNotifications.swift`), so it works with the app in the background or closed: it reads
  the session token the page kept in the iPhone Keychain (`src/lib/nativeSession.ts`), asks `/api/auth/token`
  for a short-lived pass, and posts to `/api/fn/push-reply`. A reply that cannot be sent is announced in a
  notification, never lost silently.
- **Badge**: the number of unread finder notes (across the households the person can read) is sent with each
  alert, set again whenever the app counts its inbox, and returned by `push-reply`.
- **Family**: every person who can read the household's inbox is alerted, each by their own settings and on
  their own phones. A member who leaves or is removed stops being alerted.
- **Settings** (Settings, then Notifications, in the app): found, new messages, tag scanned, "Hide note text
  on the lock screen" and the email copy. Stored per person in `qurtag.push_settings`. With the text hidden the
  alert says only "You have a new note": no note, no item name.
- **Email copy** (needs `RESEND_API_KEY`): a person with a phone who was sent an alert and has not read the note
  10 minutes later gets one email per conversation, through the existing Resend path. Opening the alert opens
  the conversation, which marks it read. Switch it off in Settings. A person with no phone registered is
  emailed at once, as before; a person whose phone Apple refused is emailed at once too.
- **What a push carries**: the lock screen text, the conversation id (so a tap opens it and Reply knows where
  to post), the badge, and the category. Never a finder's token, name, email or address.
- **Device tokens** are in `qurtag.push_devices` (account, token, sandbox or production, first and last seen).
  No role the app uses can read the table and no route returns a token. A token goes when the person signs out,
  deletes the account, registers it on another account, or Apple answers 410 or 400 BadDeviceToken for it.
- **How it runs**: a finder note queues work in the outbox; the finder route nudges `/api/jobs/outbox` at once,
  and Vercel Cron runs it every 5 minutes (the email copy is due 10 minutes after a note, a scan alert 2 minutes
  after the scan) plus the daily 05:00 UTC run. The finder's request never waits for Apple. A failed try is
  repeated with the outbox's backoff and never alerts anyone twice (`qurtag.note_alerts`, and the note's id as
  Apple's collapse id).

Database changes are rollout step 8 in `~/Claude/Rollouts/QurTag-rollout-schema` (`8-push.sql`, a copy of
`db/push.sql` with a migration record, and `undo-8-push.sql`); it needs steps 5 and 6. Run it before merging the
pull request that adds push.

**Settings** (Vercel, project `qurtag`, Production). With the first three missing, sending is a no-op that logs
once, and everything else works (people are emailed at once, as before):

| Setting | What |
| --- | --- |
| `APNS_KEY_ID` | the key's 10-character id (shown in Apple's key list, and in the file name `AuthKey_<id>.p8`) |
| `APNS_TEAM_ID` | the Apple team id, `CQUVU6BHHA` |
| `APNS_KEY_P8` | the whole contents of the `.p8` file, including the BEGIN and END lines |
| `APNS_BUNDLE_ID` | optional; default `app.impactconsultingai.qurtag` |
| `APNS_ENV` | optional; `production` (default; TestFlight and App Store builds) or `sandbox` (builds run from Xcode). A phone registers for the Apple server its build uses and a deployment sends only to phones of its own kind |

`QURTAG_PUSH_RATE_PER_ACCOUNT` (default 30 a minute) and `QURTAG_PUSH_RATE_PER_IP` (120) limit the push routes.
`QURTAG_APNS_URL` replaces Apple's address and exists for the local tests only. `apnsFromEnv` takes the function that
opens its HTTP/2 connection as an optional last argument, defaulting to `http2.connect`; the unit tests pass their own
and answer as Apple in process, so they need no network port.

**Apple setup.** One APNs Auth Key (Apple Developer, Certificates, Identifiers & Profiles, Keys) serves every
app of the team, so the company's existing key can be reused. The App ID `app.impactconsultingai.qurtag` needs
the Push Notifications and Time Sensitive Notifications capabilities (Xcode's automatic signing turns them on
from `App.entitlements`). `aps-environment` in the entitlements file stays `development`; Xcode makes it
`production` when it signs a TestFlight or App Store build.

## Contact us (support)

A Contact us form in Help, and "Question about a charge?" on the Membership screen. It posts to
`/api/fn/support` (`server/routes/billing.ts`), which stores the message in `qurtag.support_requests`
(topic billing, account, finder or other; open or closed; `db/support.sql`, rollout step 7). Signed in, the
account, household and plan are attached by the database and the reply email is the account's; signed out, a
reply email is required. The form has no place for card details and says not to send them. Limits: 5
messages an hour per network address (`QURTAG_SUPPORT_RATE_PER_IP`), 5 an hour per account or email address
and 100 an hour in all (in the database), and a hidden honeypot field a robot fills. No table is reachable
by any request; only `server_support_create` writes and only the Super Admin functions read.

- Super Admin area (`/app/admin`): "Contact requests" lists open ones, oldest first, with Close; both are
  written to the admin log.
- `qurtag.factory_metrics` also returns `support_open`, `support_30d` and `support_oldest_open_days`, the
  names the Company OS support queue reads.
- With `RESEND_API_KEY` set, a notice goes to info@impactconsulting.ai with reply-to set to the sender.
  Without it the message is only stored.

## Moderation of finders' notes (App Store guideline 1.2)

A finder is an anonymous stranger who writes to an owner, so the app has the four things Apple asks for.
Database half: `db/moderation.sql` (rollout step 9, needs steps 3, 7 and 8). Server half: `server/moderation/`.

| Need | What it is | Where |
| --- | --- | --- |
| Filter | Every note is checked in the finder route before it reaches the database. A slur or a threat (a small hand-kept list in `server/moderation/wordlist.ts`, no outside service) is accepted and **held**: the finder sees the normal confirmation, the owner sees "This note may be offensive. Show it?" with Show it and Report, and the text reaches the owner's phone only after Show it (the owner's read policy leaves held notes out; alerts for a held note carry no text). A note that is only links, or has more than 2, is refused with a plain sentence. Limits in the database: 5 notes a minute and 30 an hour per conversation, 60 an hour per tag, 20 new conversations per tag a day, plus the route's 12 notes a minute per network address. An identical note within 10 minutes is accepted but stored once | `server/moderation/filter.ts`, `server/routes/finder.ts`, `qurtag.server_finder_open` and `server_finder_post` |
| Report | Under each finder note in a conversation: Report, with a reason (harassment, spam, threats, inappropriate, other) and an optional comment. The note is hidden from the owner at once and goes to `qurtag.message_reports`. After a report the app offers to block the finder | `src/routes/app/InboxThread.tsx`, `qurtag.report_message` |
| Respond within 24 hours | Super Admin area (`/app/admin`), "Reported notes": open reports oldest first, with the note's text, the reason, the owner's comment and the item. Actions: **Hide for everyone**, **Dismiss**, **Block finder**. Each closes the report and is written to the admin log (`hide_message`, `dismiss_report`, `block_finder`) in the same step | `src/routes/app/Admin.tsx`, `qurtag.admin_reports_list`, `admin_report_resolve` |
| Block | "Block this finder" on a conversation (under More). The finder's conversation token can no longer write (a trigger on `messages` refuses it, whichever function inserts), the conversation and its notes leave the owner's inbox, and the finder gets only "This conversation is closed." For 30 days, new conversations on any tag of the household from the same network (a keyed hash of the address, `qurtag.finder_blocks`, rollout step 13) are refused with the same words as a paused tag, so a block is not announced. Someone on another network can still write; "Pause new notes on this tag" stops that. Owners see and unblock blocked finders in Settings, under Blocked finders (unblocking lifts the network block); a finder a Super Admin blocked cannot be unblocked by the owner | `src/components/moderation/BlockedFinders.tsx`, `qurtag.block_finder`, `unblock_finder`, `my_blocked_finders` |
| Published contact | /terms section 9 (zero tolerance, how to report and block, reports reviewed within 24 hours), the Help answer "Report or block a finder", and a "Report a problem with this page" link on the finder's page. Contact stays info@impactconsulting.ai | `src/routes/marketing/Terms.tsx`, `Help.tsx`, `src/routes/finder/FinderView.tsx` |

- The Company OS counts: `qurtag.factory_metrics` returns `reports_open`, `reports_30d` and
  `reports_oldest_open_days`, and **also adds open reports to `support_open`, `support_30d` and
  `support_oldest_open_days`**, because those three names are all the Factory's support-ticket reader knows.
  A report is an item that must be answered within 24 hours, so it belongs in that queue.
- Alerts to the founder (`db/admin-alerts.sql`, rollout step 9b, needs step 9): each new report, and each note the filter holds, queues one `admin_alert` outbox row
  (`server/routes/outbox.ts`). Every super admin with "Admin alerts" on (Settings, shown to super admins only,
  on by default; `push_settings.admin_on`) gets an iPhone push, category `QURTAG_ADMIN`, time-sensitive: "New
  report on QuR Tag. Review it in Admin." (or "N new reports on QuR Tag"), never any note text; a tap opens
  `/app/admin#reported-notes`. With `RESEND_API_KEY` set, a plain email with a link to /app/admin goes to
  info@impactconsulting.ai; without it, no email. At most one alert per 10 minutes (`admin_alert_state`):
  rows queued inside the window wait for it to end and the next alert says how many are waiting, so none is
  dropped; a failed send puts the window back and is retried. Tested in `scripts/qurtag/push.test.mjs`.
- A held note counts as unread for the owner and in the app icon badge, but its text is not in the inbox
  preview or any notification.
- Tested in `scripts/qurtag/moderation.test.mjs` (database and routes) and `scripts/qurtag/unit/moderation.test.ts`
  (the filter). To change the word list, edit `server/moderation/wordlist.ts` only.

## The finder loop (rollout step 13)

`db/ux-fixes.sql` (rollout step 13, undo `db/undo-ux-fixes.sql`), `server/routes/finderLoop.ts`, `server/routes/finderCrypto.ts`,
`src/routes/finder/FinderLoop.tsx`, `src/routes/finder/Reply.tsx`. The block comments of the SQL file and `finderLoop.ts` explain
each choice.

- **After the first note** the finder page says "Sent. We have told the owner.", with safe-handover advice, and offers "Save this
  conversation": the private link (share sheet or copy) and a **conversation code** (12 characters, shown as K7M2-P9XQ-4TRB). Typed at
  `qurtag.com/reply` (or carried after `#` in that address) on any browser it opens the conversation. The conversation token is derived
  from the code with a keyed hash (`QURTAG_FINDER_SECRET`, else `QURTAG_AUTH_SECRET`), so the database still keeps only the token's
  SHA-256; wrong codes count under the short code limits. Changing the secret stops old codes working; their links still work.
- **Optional email for replies.** Next to the box: "Your email is never shown to the owner or anyone else. We use it only to tell you
  when the owner replies, and delete it when the conversation closes." The server encrypts the address and the conversation token
  (AES-256-GCM, key derived from the same secret) and the database keeps only that (`threads.finder_email_enc`); no role the app uses
  can read the column. Each owner reply queues one `finder_reply` outbox row; the outbox sends at most one email per conversation per 10
  minutes (replies in between go in the same email) with the replies, a link back (`/find/<tag>#t=<token>`), a spam reminder and a
  one-click stop (`List-Unsubscribe`, `/api/fn/finder-email-stop`). An owner reply nudges the outbox at once (`afterRpc` in the data
  API). The address is deleted when the conversation is closed or the finder is blocked, right after the last email when the owner
  marks it returned, on stop, and after 30 days without a note (the daily job, `server_finder_sweep`). The field is shown only when
  email is set up.
- **Finder page states**: "Seen by the owner" under the finder's last note once the owner opened it; "The owner has it back. Thank you
  for being kind." after "I have it back" (the owner can add a one-line thank-you); a kinder ending when closed; a paused item says the
  owner is not taking new notes; an old (switched-off or replaced) tag answers 410 and says so, separately from a code that never existed
  (404), with how to still help and reach QuR Tag.
- **Owner**: in a conversation the note and the reply box come first, "I have it back" is the main action once the owner replied, and
  Archive, Pause new notes on this tag (`set_item_notes_paused`; existing conversations go on), Close to this finder and Block are under
  More. A held note held for a threat shows safety advice. The inbox previews a held note without its words, labels several finders of
  one item Finder 1, Finder 2, shows who wrote a reply in a Family ("Sam:", `messages.sender_user_id`), and keeps archived conversations
  under Archived (a new note brings one back).
- Tested in `scripts/qurtag/finder-loop.test.mjs` (e2e, on the copy of the server that captures email) and
  `scripts/qurtag/unit/finder-loop.test.ts`.

## Tag styles, short codes and print-ready files

**Styles** (tag page, `src/routes/app/TagPrint.tsx`): six styles, each in three looks (Clean, Bold, Playful), on US
Letter or A4 with several copies a page.

| Style | One piece | Copies on Letter / A4 | Notes |
| --- | --- | --- | --- |
| Small sticker | 1.25 x 1.25 in | 35 / 35 | cut marks; bold "LOST? SCAN ME" line above the code (1 in leaves no room for a line a person can read), the QuR mark beside the code and the short address under it, horizontal, at about 8 pt |
| Label strip | 2.625 x 1 in | 30 / 18 | on Letter the standard 30 per sheet address label sheet (3 across, 10 down), no marks |
| Key fob insert | 1 x 1.4 in, two sides | 18 / 18 | front "IF FOUND, SCAN ME" and QR, back short code and address; fold line; the back is printed upside down so it reads upright once folded |
| Wallet card | 3.375 x 2.125 in | 8 / 8 | cut marks |
| Bag tag | 2.4 x 3.5 in folded | 3 / 3 | "If found" large; fold line |
| Clothing strip | 2.5 x 1 in | 16 / 18 | "IF FOUND, SCAN ME" in large capitals; iron-on transfer paper; "Print mirrored" flips the whole page |

The page prints a few copies unless the person chooses more (`defaultCopies` in `src/lib/tagLayout.ts`: 4 small stickers,
3 label strips, 2 key fob inserts, 2 wallet cards, 1 bag tag, 4 clothing strips), so the rest of a sheet is left for the
next thing. "Print several items on one page" (`/app/tags/sheet`, `src/routes/app/TagSheet.tsx`, linked from Tags and from
each tag page) puts the tags of several items on one sheet in one style, with the number of copies of each; the top margin
of every sheet names each item with its short address (`sheetLabel`), which is also printed on each piece. A tag's page
opens on the style the tag was last printed in or, for a tag never printed, the style its item's name suits
(`src/lib/printPrefs.ts`, kept on the device); the look and paper are remembered for all tags. The item's name is printed on
a tag ("On: ..." on the wallet card and the bag tag) only when the owner ticks "Print the item's name on the tag"; it is
off by default because a name on a child's bag tells any stranger the child's name. Each style says what it needs (a
clear holder for the key fob, wallet card and bag tag) and a way to do without.

On the web, Print and Save the PDF are two equal choices (`src/components/print/PrintChoices.tsx`), with a line for people
without a printer (a library or a print shop). Inside another app's browser (Facebook, Instagram, Messenger, TikTok,
LinkedIn and others, `src/lib/inAppBrowser.ts`) the screen first says to open the page in Safari or Chrome, with Copy the
link and, on Android, Open in Chrome.

Every style has a thin orange QuR Tag frame (with a black keyline on the yellow Playful plate). Heavy lines are set in
Helvetica-Bold; the PDF names that face, but `pdftoppm` without a Helvetica Bold substitute draws it regular, so check
weight in the SVG previews or a Quartz/Chrome render.

The sizes, grids and the QR rules are in `src/lib/tagLayout.ts`. The QR code is always error correction level H,
printed at least 0.75 in (`MIN_QR_IN`; `qrSize` throws below it) with a quiet zone of at least 2 modules, black on white
in every look. A tag is a list of shapes (`src/lib/tagScene.ts`) drawn as SVG (the preview and the PNG) and as vector PDF
(`src/lib/tagPdf.ts`, Helvetica base fonts, no font file). `npx tsx scripts/qurtag/render-tags.mjs <folder>` writes every
style and look as PDF and (with poppler) PNG; the unit tests decode the QR code of each at 300 dpi.

**Print-ready file**: one piece at exact size with 0.125 in bleed on every side, as a 600 dpi PNG (resolution stamped in
the file) and a PDF with trim and bleed boxes, for any online sticker printer. No vendor is named or linked.

**Short codes** (`db/shortcodes.sql`, rollout step 10): every tag has `short_code`, 6 characters (5 are allowed) from
`abcdefghjkmnpqrstuvwxyz23456789` (no 0, o, 1, l, i), at least one digit, lower case, unique. A trigger gives each new tag
its code. `/<code>` (any case) is rewritten by `vercel.json` to `/api/fn?go=<code>` (`server/routes/shortcode.ts`) and
answers 302 to `/find/<tag>`; an unknown code answers an honest 404 page ("This code isn't registered"), and the code of a tag that was
switched off or replaced answers a 410 page, "This tag is no longer active" (`db/short-code-gone.sql`, rollout step 19, undo
`db/undo-short-code-gone.sql`; until it is applied that case is the 404). The rewrite matches only
5 or 6 characters that hold a digit, so it never catches a page of the site. Limits: 30 lookups a minute per network address
and instance, and in the database 20 wrong guesses per visitor in 10 minutes and 600 in a minute in all, counted under a
keyed hash of the address. The QR code still holds the full `/find/` address, so a printed tag never depends on the lookup.

**Make it last** (`/make-it-last`, `src/routes/marketing/MakeItLast.tsx`): plain, brand-neutral advice on paper, covers,
holders and clothing. It names no brand and links to no shop; the same page opens inside the iPhone app. The app does not
sell tags.

## Features that are switched off

`src/lib/features.ts` hides code built for a bigger plan that cannot work yet: cash rewards,
courier labels, trips, partner drop-off points, insurance packets, wallet passes, location
sharing and web push (the browser kind; the iPhone app's alerts are described above). Their tables are not in
schema `qurtag`. `VITE_QURTAG_LABS=1` shows them for local work only. The old Supabase
migrations for them are kept in `supabase/migrations` for reference; they are not
deployed.

## Working on it

```bash
npm install
npm run typecheck     # app, Vite config and server code
npm run test:unit     # the finder routes, the payment code, the push code, the tag layout maths and drawn tags (QR codes decoded back), the short code route, with stand-ins; opens no network port, so it runs in a sandbox that refuses them
npm run test:e2e      # the whole loop, memberships, webhooks, Family, push alerts (with a stand-in Apple server), short codes, moderation, measures and the finder loop (codes, the finder's email, blocks, pause), on a throwaway local Postgres (needs Docker)
npm run build
```

**Large text.** `scripts/qurtag/large-text.check.mjs` opens the signed-in screens, sign-in, Help, Terms and the finder's page in
WebKit at 375, 402 and 430 px wide, at the root font sizes 17, 23, 28, 33 and 53 px (the iPhone's default, its largest standard
text size and Accessibility 1, 2 and 5), and fails on sideways scrolling, a word broken in the middle, overlapping controls, a
button smaller than 44 by 44 px, a cut-off heading, or an Inbox tab not named "Inbox, N unread". It needs a running app on a
throwaway database (below) and any copy of Playwright with WebKit, which the app does not depend on:
`QURTAG_TEST_BASE=http://localhost:5173 NODE_PATH=<folder holding playwright> node scripts/qurtag/large-text.check.mjs`
(`QURTAG_SHOTS=<folder>` keeps a screenshot of each case).

To try the app by hand: `npm run dev:local` (a local database with the schema, plus the
server functions on 127.0.0.1:56861), then in another Terminal
`QURTAG_API_PROXY=http://127.0.0.1:56861 npm run dev` and open http://localhost:5173.

The logo (the "QuR" mark, the lockup with the tagline "Stick it on. Get it back.") is drawn once
in `scripts/brand/build-brand.mjs`; `npm run brand` writes the iPhone app icon and splash, the
favicons, the web app icons, `public/brand/*.svg`, the share image `public/og.png` and the paths the
`Wordmark` component draws (`src/components/brand/logoPaths.ts`).

Stack: React 18, TypeScript, Vite, Tailwind, React Router 7, Better Auth 1.7.7, pg,
postgrest-js. QR codes are made in the browser (`qrcode.react`) and drawn by `src/lib/tagStyles.ts`; the tag page
prints a vector page of tags, or saves it as a PDF. Colours are CSS variables (`src/index.css`)
with a dark set under `.dark`, so every page follows the theme without per-page dark rules.

## Android app

The Android app (package `app.impactconsultingai.qurtag`, Google Play) is the same web app in a Capacitor shell <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
(`android/`), configured in the `android` part of `capacitor.config.ts`.

- `npm run cap:android` builds the web app, puts the app shell in place, syncs it into `android/` and checks the
  bundle (`scripts/native/check-android-bundle.mjs`: the app shell, the live site, the RevenueCat Android key, no
  local server, no plain http, no inspector). Then `cd android && ./gradlew bundleRelease` with Android Studio's
  JDK writes `android/app/build/outputs/bundle/release/app-release.aab`. Release signing reads the gitignored
  `android/keystore.properties` (see `keystore.properties.example`); the upload key is outside the repo.
  versionName follows the iPhone app's version; versionCode counts up by one for every upload.
- The pages load from `https://localhost`, which the server trusts and answers with CORS as it does the iPhone
  origin (`server/auth/origins.ts`, `server/auth/phoneCors.ts`).
- No push on Android: there is no Firebase project, so the push plugin is left out of the Android build
  (`android.includePlugins`) and `pushOffered()` in `src/lib/platform.ts` hides the alert settings, the alerts
  step and the permission question. Finders' notes reach Android owners by email, as on the web. The app asks for
  no runtime permission: the photo picker is Android's own, which needs none, and files go to the app's cache
  before the share sheet (which offers Print, Drive and others). The manifest holds only internet, network state
  and Google Play Billing. <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
- The back button closes an open dialog, steps back through screens, goes to Items from a screen with nothing
  behind it, and leaves the app on Items or the sign-in screen (`src/lib/androidBack.ts`).
- With no network at start, the phone apps say "Can't reach QuR Tag" with Try again instead of the sign-in
  screen, and a failed session check never signs anyone out (`src/lib/auth.tsx`). The inbox says when notes could
  not load instead of "No notes yet".
- The window, the launch screen (near-black with the mark) and the strips behind the system bars follow the
  page's light or dark mode (`AndroidBarsPlugin.java`, `setAndroidBars`). Icons and the launch screen are drawn
  from `public/brand/qurtag-mark.svg` by `design/android/build.sh`, which also writes the Play Store icon and <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->
  feature graphic.
- An emulator test build against the local server: `QURTAG_ANDROID_TEST_BUILD=1 VITE_QURTAG_API_URL=http://localhost:56861`
  for the build and sync, `adb reverse tcp:56861 tcp:56861`, and `npm run dev:local` for the server. That build
  allows plain http to the local server and Chrome's inspector; the bundle check refuses both for an upload.
- `/delete-account` is the public page that says how to delete an account without the app (Google Play asks for one). <!-- source: the Play Console listing for app.impactconsultingai.qurtag (Android release prepared 10 Nov 2026) -->

## iPhone app

The iPhone app (bundle id `app.impactconsultingai.qurtag`) is this web app in a Capacitor
shell (`capacitor.config.ts`, `ios/`). The old Expo stub in `mobile/` is not used.

- `npm run cap:sync` builds the web app and copies it into `ios/`; `npm run cap:ios` also opens Xcode.
- The app loads its pages from `capacitor://localhost`, so it calls the live site by full
  address (`src/lib/platform.ts`). The server answers that origin with CORS including
  credentials (`server/auth/phoneCors.ts`, the data API) and Better Auth trusts it
  (`server/auth/origins.ts`). The session is a bearer token kept on the phone (Better Auth's
  `bearer` plugin), never a cookie across origins.
- The app opens to `/app`. Links to other sites open in Safari's sheet, which has a Done button back to the app.
- The item photo picker offers Take Photo and the photo library, so `Info.plist` carries
  `NSCameraUsageDescription` and `NSPhotoLibraryUsageDescription`; iOS asks the first time either is
  used. The app requests no location or NFC permission, and asks for notifications once, as described under "iPhone push notifications". The tag page's
  "Print or share" makes the chosen page of tags on the phone as a vector PDF (`src/lib/tagPdf.ts`) and opens the
  iOS share sheet through `@capacitor/share` and `@capacitor/filesystem` (`src/lib/saveFile.ts`), which offers Print,
  Save to Files and AirDrop. On the web it opens the browser's print dialog, or downloads the PDF.
- Terms, Privacy and Help, opened inside the app, show a plain header with a Back button instead of
  the website's menu (`src/components/layout/MarketingLayout.tsx`).
- On a phone (the app, and the website under 768px wide) the signed-in screens use a bottom tab bar
  (Items, Inbox, Settings); wider screens use a sidebar (`src/components/layout/AppLayout.tsx`). Each
  screen has a title, and nested screens a Back button (`src/components/layout/AppPage.tsx`).
  Help, Terms, Privacy and Make it last open inside that frame for signed-in people, at `/app/help`, `/app/terms`,
  `/app/privacy` and `/app/make-it-last` (`InAppDoc` in `src/routes/marketing/parts.tsx`); the public pages stay for visitors.
  A new account, and any account with no items, opens the first-tag walkthrough at `/app/first-tag`
  (`src/routes/app/FirstTag.tsx`; skippable, resumes from Items; style chosen by `src/lib/tagRecommend.ts`). Print (or Save the
  PDF) is the main action of the print step, with "I have printed it" after it. The test step asks the owner to scan the printed
  tag with the phone camera and say whether the item's page opened; the finder page's test mode (`/find/<code>#test=1`: no scan
  recorded, nothing sent) is the fallback for someone with no tag yet, worded as "the page a finder sees". A visit by someone signed in on that browser to a tag of their own household is not recorded as a scan either
  (the page asks the data API, under row security, whether the tag is theirs; `shouldRecordScan` in `src/lib/finder.ts`), so an
  owner's own camera scan stays out of the scan history and the measures when their phone's browser is signed in. The last step is the
  iPhone's alerts in the app and, on the web when email is on, the email check below. Items shows a Getting started card (add,
  print, stick on, scan the printed tag; alerts in the app) until its steps are done or skipped; "I stuck it on" and "It opened"
  are buttons with a separate Skip, and opening the test view does not tick the scan step. The card is hidden for someone who
  joined a family. Progress is kept per account in the browser or phone (`src/lib/gettingStarted.ts`), as the database has
  no preferences table; so is each tag's printed and stuck-on state (`src/lib/tagProgress.ts`), which Items shows as the item's
  status ("Tag ready to print", "Printed, not stuck on yet", "Tag is on"). The item name box says "Describe the thing, not the
  person", and the name and the word for the finder warn, without blocking, when they look like they hold a name, a phone
  number, an email or a street address (`src/lib/personalDetails.ts`). Add item checks the plan's limit when it opens
  (`src/lib/itemLimit.ts`). Help at `/app/help` is grouped by task with search (`src/lib/helpContent.ts`), and each main screen has a
  "?" in its top bar that opens the matching group. Each top-level screen has a phone top bar (the QuR Tag brand at the left; Add item on Items, Help and the account
  avatar at the right) over a large title that collapses into it (`AppPage`); the account card in Settings opens `/app/account` (name, password, data, deleting, signing out).
  The How it works pictures are in `public/how` (tags drawn by `src/lib/tagStyles.ts`, written by `npx tsx scripts/qurtag/how-tags.mjs`; two real screenshots; light and dark).
- The app follows the phone's light or dark setting, and Settings lets the owner pick Light, Auto or Dark.
- The app follows the phone's text size at every size, the Accessibility sizes included (the root font size is the system body
  size, `src/index.css`, and every text size is in rem). From the largest standard size up, `src/lib/textSize.ts` marks the page
  `text-ax` (and `text-axx` from 40 px), and the `ax:` and `axx:` Tailwind variants change layouts rather than only sizes: rows with
  a picture put the text under it, decorative icon chips are left out, switches drop under their text, grids become one column,
  bars put the title on its own line, button labels may wrap, and side padding, gaps and corner radii keep their standard size in
  px. Pictures, icons and switches are sized in px. Words wrap whole (`overflow-wrap: break-word`).
- The app asks for notification permission once, right after the first item is saved, behind a short
  explanation (`src/components/push/PushPrimer.tsx`), never at launch. See "iPhone push notifications".
- Version and build number are `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` in
  `ios/App/App.xcodeproj/project.pbxproj`.
