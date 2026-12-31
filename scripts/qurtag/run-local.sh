#!/usr/bin/env bash
# The local end-to-end test of QuR Tag on its own backend.
#
#   bash scripts/qurtag/run-local.sh          (npm run test:e2e)
#
# Starts Supabase's Postgres 17 image as a stand-in for the shared project (container
# qurtag-e2e-pg on 127.0.0.1:56850, removed at the end), adds decoy apps
# (scripts/qurtag/decoys.sql), applies db/qurtag.sql and db/logins.sql exactly as
# the rollout does (db/admin.sql, db/support.sql, db/push.sql, db/moderation.sql, db/admin-alerts.sql, db/measures.sql, db/ux-fixes.sql and db/google-play.sql too; as `postgres`, which is not a superuser there, with fresh passwords
# sent as SCRAM verifiers), starts the four server functions (with email off, as in production today: accounts are confirmed at once) on 127.0.0.1:56851, and
# runs scripts/qurtag/e2e.test.mjs. QURTAG_E2E_KEEP=1 leaves the database running
# afterwards. QURTAG_LOCAL_SERVE=1 skips the tests and keeps the server functions up for
# trying the app by hand (npm run dev:local).
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE="${QURTAG_E2E_IMAGE:-public.ecr.aws/supabase/postgres:17.11.0.002}"
NAME=qurtag-e2e-pg
PG_PORT=56850
API_PORT=56851
if [[ "${QURTAG_LOCAL_SERVE:-}" == 1 ]]; then
  # Its own container and ports, so the tests can run beside it.
  NAME=qurtag-dev-pg
  PG_PORT=56860
  API_PORT=56861
fi
WORK="$(mktemp -d)"
PW="$(openssl rand -hex 16)"
server_pid=""

cleanup() {
  [[ -n "$server_pid" ]] && kill "$server_pid" 2>/dev/null || true
  if [[ "${QURTAG_E2E_KEEP:-}" != 1 ]]; then
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD="$PW" -p "127.0.0.1:$PG_PORT:5432" "$IMAGE" >/dev/null
for _ in $(seq 1 60); do
  PGPASSWORD="$PW" psql "host=127.0.0.1 port=$PG_PORT user=postgres dbname=postgres" -XAtc 'select 1' >/dev/null 2>&1 && break
  sleep 1
done
sleep 3

ADMIN="postgres://postgres:$PW@127.0.0.1:$PG_PORT/postgres"
PLATFORM="postgres://supabase_admin:$PW@127.0.0.1:$PG_PORT/postgres"
AUTH_PW="$(openssl rand -hex 24)"; DATA_PW="$(openssl rand -hex 24)"; SERVER_PW="$(openssl rand -hex 24)"
FACTORY_TOKEN="$(openssl rand -hex 24)"

psql "$PLATFORM" -X -q -v ON_ERROR_STOP=1 -f scripts/qurtag/decoys.sql
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/qurtag.sql
# Rollout steps 5 and 6 (memberships and the Family household), as the rollout applies them.
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/membership.sql
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/family.sql
AUTH_PW="$AUTH_PW" DATA_PW="$DATA_PW" SERVER_PW="$SERVER_PW" FACTORY_TOKEN="$FACTORY_TOKEN" ADMIN="$ADMIN" \
  node scripts/qurtag/apply-logins.mjs
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/admin.sql
# Rollout step 7 (the Contact us form and its queue; needs the admin role).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/support.sql
# Rollout step 8 (iPhone push notifications; needs steps 5 and 6).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/push.sql
# Rollout step 9 (moderation of finders' notes; needs steps 3, 7 and 8).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/moderation.sql
# Rollout step 9b (alerts to the super admins for new reports; needs step 9).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/admin-alerts.sql
# Rollout step 10 (short codes).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/shortcodes.sql
# Rollout step 12 (first-party measures; needs steps 5, 8 and 9).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/measures.sql
# Rollout step 13 (the finder loop: conversation codes, the finder's optional email, pause, network blocks; needs steps 3 to 12).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/ux-fixes.sql
# Rollout step 15 (memberships bought in the Android app through Google Play; needs steps 5 and 12).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/google-play.sql
# Rollout step 16 (where each new account came from; needs step 12).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/signup-source.sql
# Rollout step 17 (the Company OS's read of those sources; needs step 16).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/factory-signup-sources.sql
# Rollout step 18 (anonymous page views, and the "visits" key in factory_metrics; needs step 12).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/page-views.sql
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/visits-leave-out-test.sql
# Rollout step 19 (a switched-off or replaced tag's short code says so, not "not registered"; needs step 10).
psql "$ADMIN" -X -q -v ON_ERROR_STOP=1 -1 -f db/short-code-gone.sql
echo "schema, logins, the admin role, push, moderation, short codes, measures, the finder loop, Google Play memberships, the sign-up source and its reader, and the page views applied"

export QURTAG_AUTH_URL="http://127.0.0.1:$API_PORT"
export QURTAG_DATABASE_URL="postgres://qurtag_auth:$AUTH_PW@127.0.0.1:$PG_PORT/postgres"
export QURTAG_DATABASE_URL_DATA="postgres://qurtag_authenticator:$DATA_PW@127.0.0.1:$PG_PORT/postgres"
export QURTAG_DATABASE_URL_SERVER="postgres://qurtag_server:$SERVER_PW@127.0.0.1:$PG_PORT/postgres"
export QURTAG_AUTH_SECRET="$(openssl rand -hex 32)"
export CRON_SECRET="$(openssl rand -hex 16)"
export QURTAG_LOCAL_PORT=$API_PORT
# Payment settings for the tests: made-up values, so signed webhook fixtures can be checked.
# (Nothing here is a real key and nothing reaches Stripe or RevenueCat.)
export STRIPE_SECRET_KEY="sk_test_local_fixture"
export STRIPE_WEBHOOK_SECRET="whsec_local_fixture_$(openssl rand -hex 8)"
export STRIPE_PRICE_PLUS_YEARLY="price_test_plus_year"
export STRIPE_PRICE_FAMILY_YEARLY="price_test_family_year"
# The test makes more requests a minute than a person would.
export QURTAG_BILLING_RATE_PER_ACCOUNT=1000
export QURTAG_BILLING_RATE_PER_IP=1000
export REVENUECAT_WEBHOOK_AUTH="rc_local_fixture_$(openssl rand -hex 8)"

if [[ "${QURTAG_LOCAL_SERVE:-}" == 1 ]]; then
  # Try the app by hand: the server stays up until Ctrl-C, then everything is removed.
  # In another Terminal: QURTAG_API_PROXY=http://127.0.0.1:$API_PORT npm run dev
  echo "server functions on http://127.0.0.1:$API_PORT; run the app with QURTAG_API_PROXY=http://127.0.0.1:$API_PORT npm run dev"
  export QURTAG_AUTH_URL="http://localhost:5173"
  npx tsx scripts/qurtag/local-server.ts
  exit 0
fi

npx tsx scripts/qurtag/local-server.ts > "$WORK/server.log" 2>&1 &
server_pid=$!
for _ in $(seq 1 40); do
  curl -s "http://127.0.0.1:$API_PORT/api/auth/ok" >/dev/null 2>&1 && break
  sleep 0.5
done

# A second copy of the server with a fake email sender (messages appended to a file), for
# the password reset tests. Same database and secret; email counts as set up there.
MAIL_PORT=$((API_PORT + 1))
QURTAG_LOCAL_PORT=$MAIL_PORT QURTAG_MAIL_MODE=capture QURTAG_MAIL_CAPTURE_FILE="$WORK/mail.jsonl" \
  npx tsx scripts/qurtag/local-server.ts > "$WORK/mail-server.log" 2>&1 &
mail_pid=$!
trap 'kill $mail_pid 2>/dev/null || true; cleanup' EXIT
for _ in $(seq 1 40); do
  curl -s "http://127.0.0.1:$MAIL_PORT/api/auth/ok" >/dev/null 2>&1 && break
  sleep 0.5
done

# A third copy for the push notification tests: email captured to a file, and Apple's server
# replaced by a stand-in the test itself runs (scripts/qurtag/push.test.mjs). The signing key is
# made here and thrown away; nothing reaches Apple. Its address is its own, so the outbox nudge
# it sends after a note comes back to it.
PUSH_PORT=$((API_PORT + 2))
APNS_MOCK_PORT=$((API_PORT + 3))
openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out "$WORK/apns-key.p8" 2>/dev/null
openssl ec -in "$WORK/apns-key.p8" -pubout -out "$WORK/apns-pub.pem" 2>/dev/null
QURTAG_LOCAL_PORT=$PUSH_PORT QURTAG_AUTH_URL="http://127.0.0.1:$PUSH_PORT" \
  QURTAG_MAIL_MODE=capture QURTAG_MAIL_CAPTURE_FILE="$WORK/push-mail.jsonl" \
  APNS_KEY_ID=TESTKEY123 APNS_TEAM_ID=CQUVU6BHHA APNS_KEY_P8="$(cat "$WORK/apns-key.p8")" \
  QURTAG_APNS_URL="http://127.0.0.1:$APNS_MOCK_PORT" \
  npx tsx scripts/qurtag/local-server.ts > "$WORK/push-server.log" 2>&1 &
push_pid=$!
trap 'kill $push_pid $mail_pid 2>/dev/null || true; cleanup' EXIT
for _ in $(seq 1 40); do
  curl -s "http://127.0.0.1:$PUSH_PORT/api/auth/ok" >/dev/null 2>&1 && break
  sleep 0.5
done

QURTAG_TEST_MAIL_BASE="http://127.0.0.1:$MAIL_PORT" \
QURTAG_TEST_MAIL_FILE="$WORK/mail.jsonl" \
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_AUTH="$QURTAG_DATABASE_URL" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_FACTORY_TOKEN="$FACTORY_TOKEN" \
  npx tsx scripts/qurtag/e2e.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
QURTAG_TEST_MAIL_BASE="http://127.0.0.1:$MAIL_PORT" \
QURTAG_TEST_MAIL_FILE="$WORK/mail.jsonl" \
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
  npx tsx scripts/qurtag/reset.test.mjs || { echo "--- server logs"; tail -40 "$WORK/server.log" "$WORK/mail-server.log"; exit 1; }
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_MAIL_BASE="http://127.0.0.1:$MAIL_PORT" \
QURTAG_TEST_MAIL_FILE="$WORK/mail.jsonl" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
QURTAG_TEST_FACTORY_TOKEN="$FACTORY_TOKEN" \
  npx tsx scripts/qurtag/membership.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
QURTAG_TEST_PUSH_BASE="http://127.0.0.1:$PUSH_PORT" \
QURTAG_TEST_APNS_PORT="$APNS_MOCK_PORT" \
QURTAG_TEST_APNS_PUB="$WORK/apns-pub.pem" \
QURTAG_TEST_APNS_KEY_ID=TESTKEY123 \
QURTAG_TEST_MAIL_FILE="$WORK/push-mail.jsonl" \
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
  npx tsx scripts/qurtag/push.test.mjs || { echo "--- server logs"; tail -40 "$WORK/server.log" "$WORK/push-server.log"; exit 1; }
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
  npx tsx scripts/qurtag/shortcode.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
QURTAG_TEST_FACTORY_TOKEN="$FACTORY_TOKEN" \
  npx tsx scripts/qurtag/moderation.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
QURTAG_TEST_FACTORY_TOKEN="$FACTORY_TOKEN" \
  npx tsx scripts/qurtag/measures.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
# The finder loop: conversation codes, the finder's email (captured by the push copy, which runs its own
# outbox), blocks by network, pause.
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_PUSH_BASE="http://127.0.0.1:$PUSH_PORT" \
QURTAG_TEST_MAIL_FILE="$WORK/push-mail.jsonl" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
  npx tsx scripts/qurtag/finder-loop.test.mjs || { echo "--- server logs"; tail -40 "$WORK/server.log" "$WORK/push-server.log"; exit 1; }
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
  npx tsx scripts/qurtag/signup-source.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
QURTAG_TEST_FACTORY_TOKEN="$FACTORY_TOKEN" \
  npx tsx scripts/qurtag/factory-signup-sources.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
QURTAG_TEST_BASE="http://127.0.0.1:$API_PORT" \
QURTAG_TEST_ADMIN_DB="$ADMIN" \
QURTAG_TEST_LOGIN_DB_SERVER="$QURTAG_DATABASE_URL_SERVER" \
QURTAG_TEST_LOGIN_DB_DATA="$QURTAG_DATABASE_URL_DATA" \
QURTAG_TEST_FACTORY_TOKEN="$FACTORY_TOKEN" \
  npx tsx scripts/qurtag/page-views.test.mjs || { echo "--- server log"; tail -40 "$WORK/server.log"; exit 1; }
