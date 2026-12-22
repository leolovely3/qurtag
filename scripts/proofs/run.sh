#!/usr/bin/env bash
# The proof of QuR Tag's core claim (scripts/proofs/finder-message.ts), as the Company OS's
# live-checks job runs it on the commit production runs, after the project's own install
# (npm ci); the check writes its report to $COS_PROOF_FILE and exits 0 once every part is
# reported, whatever it found. A non-zero exit means it could not finish.
set -euo pipefail
cd "$(dirname "$0")/../.."
# Node's own fetch goes through the proxy the job gives the run.
export NODE_USE_ENV_PROXY=1
exec node --import tsx scripts/proofs/finder-message.ts
