// Production builds come only from the latest main.
//
// Why this exists: production is meant to be whatever is merged to main, and
// Vercel's GitHub integration builds exactly that. The side door is a deploy
// from a working copy (`vercel --prod`, or `vercel build --prod` then
// `vercel deploy --prebuilt --prod`). A working copy is often days behind
// main or on a finished branch, and deploying it puts old code live and
// silently undoes everything merged since. The release-claim rule asks every
// session not to do that; this check makes the build itself refuse, so it
// holds for anyone, including a session that never read the rule.
//
// What it checks, when VERCEL_ENV is "production", and also when Vercel's
// tooling runs the build without naming a target (a local `vercel build`
// sets VERCEL=1 but never VERCEL_ENV, so `vercel build --prod` followed by
// `vercel deploy --prebuilt --prod` would otherwise go unchecked):
//   1. The build names its branch, and the branch is main. A deploy from a
//      working copy on another branch, or one that carries no git details at
//      all, is refused.
//   2. On Vercel, the build has git history. Vercel's GitHub builds clone the
//      repository (their logs show "git history present"); a deploy uploaded
//      from a working copy leaves .git behind, so it arrives with none and is
//      refused even if it claims to be main.
//   3. When the remote can be read (a build in a working copy), the commit is
//      the tip of main on GitHub and nothing is left uncommitted. A local
//      `vercel build` carries no branch, so check 1 already refuses it; this
//      is a second line for a branch set by hand.
//      Vercel's build machines cannot read the remote without a token, and
//      there the commit is the one GitHub just pushed, so this step is
//      skipped rather than failed.
//
// Escape hatch: PRODUCTION_FROM_MAIN_OVERRIDE set to a reason lets one build
// through and prints the reason in the build log. It is for an emergency
// only, and the person setting it removes it straight after.
//
// Preview builds on Vercel and plain local builds (npm run build, the iPhone
// and Android builds) are never stopped; Vercel previews print one line of
// what the check saw, so the evidence stays in the build log.
//
// What a build check cannot cover: moving production to an older deployment
// without building (Instant Rollback, `vercel rollback`, `vercel promote`),
// and a hand-assembled .vercel/output made without Vercel's tooling. Those
// stay under the release-claim rule.
//
// The check runs inside the "build" script, not "prebuild", so turning off
// npm's pre and post scripts (ignore-scripts) cannot skip it.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAIN = 'main';

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
      killSignal: 'SIGKILL',
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oConnectTimeout=5',
      },
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/** Reads what git can tell from here; every field may be null. */
export function readGit(cwd = process.cwd()) {
  const head = git(['rev-parse', 'HEAD'], cwd);
  if (!head) return { head: null, remoteMain: null, dirty: false };
  const line = git(['ls-remote', 'origin', `refs/heads/${MAIN}`], cwd);
  const remoteMain = line ? line.split(/\s+/)[0] || null : null;
  const status = remoteMain ? git(['status', '--porcelain', '--untracked-files=no'], cwd) : '';
  return { head, remoteMain, dirty: Boolean(status) };
}

/**
 * Decides whether this build may go on.
 * Returns { ok, message }. Pure: no environment or git access of its own.
 */
export function decide(env, gitInfo) {
  const target = env.VERCEL_ENV || '';
  const ref = env.VERCEL_GIT_COMMIT_REF || '';
  const sha = env.VERCEL_GIT_COMMIT_SHA || gitInfo.head || '';

  const checked = target === 'production' || (Boolean(env.VERCEL) && !target);
  if (!checked) {
    return {
      ok: true,
      message: env.VERCEL
        ? `production-from-main: ${target || 'local'} build, not checked (branch ${ref || 'none'}, commit ${sha.slice(0, 8) || 'unknown'}, git history ${gitInfo.head ? 'present' : 'absent'}, remote main ${gitInfo.remoteMain ? 'readable' : 'unreadable'})`
        : '',
    };
  }

  const override = (env.PRODUCTION_FROM_MAIN_OVERRIDE || '').trim();
  if (override) {
    return {
      ok: true,
      message: `production-from-main: OVERRIDDEN for this build. Reason given: "${override}". Remove PRODUCTION_FROM_MAIN_OVERRIDE now.`,
    };
  }

  if (!ref) {
    return {
      ok: false,
      message: `production-from-main: refused. This ${target ? 'production build' : 'build has no target and'} carries no git branch, which is how a deploy from a working copy looks. Production deploys come from merging to main on GitHub.`,
    };
  }
  if (ref !== MAIN) {
    return {
      ok: false,
      message: `production-from-main: refused. This production build is from branch "${ref}", not ${MAIN}. Merge to ${MAIN} on GitHub and let that deploy.`,
    };
  }
  if (env.VERCEL && !gitInfo.head) {
    return {
      ok: false,
      message:
        'production-from-main: refused. This production build has no git history, which is how a deploy uploaded from a working copy arrives. Production deploys come from merging to main on GitHub.',
    };
  }
  if (gitInfo.remoteMain && sha && gitInfo.remoteMain !== sha) {
    return {
      ok: false,
      message: `production-from-main: refused. This build is commit ${sha.slice(0, 8)}, but ${MAIN} on GitHub is at ${gitInfo.remoteMain.slice(0, 8)}. Deploying it would undo what was merged since.`,
    };
  }
  if (gitInfo.remoteMain && gitInfo.dirty) {
    return {
      ok: false,
      message: 'production-from-main: refused. This working copy has uncommitted changes, which are not on main.',
    };
  }
  return {
    ok: true,
    message: `production-from-main: ok, ${MAIN} at ${sha.slice(0, 8) || 'the pushed commit'}.`,
  };
}

function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

const isMain = Boolean(process.argv[1]) && samePath(fileURLToPath(import.meta.url), process.argv[1]);
if (isMain) {
  const result = decide(process.env, readGit());
  if (result.message) (result.ok ? console.log : console.error)(result.message);
  if (!result.ok) process.exit(1);
}
