/**
 * What a release must hold before `--ship`: a lockfile on the same version,
 * notes that are real and fresh, and no other build waiting in the npm stage.
 *
 * npm does not show its stage without a maintainer login, so a pending build is
 * inferred: a run of the publish workflow that succeeded (or is still running)
 * for a version the registry does not have. A build the operator rejected looks
 * the same from here; `--stage-rejected <version>` is how they say so.
 */
import { join } from 'node:path';
import { cmpVersion, extractReleaseNotes, parseUnreleased, parseVersion } from './semver-bump.js';

/** @typedef {import('./release.js').ReleaseContext} ReleaseContext */
/** @typedef {{version: string, sha: string, status: string, conclusion: string, url: string}} StageRun */

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json'];

/** @param {ReleaseContext} ctx */
function lockfiles(ctx) {
  return LOCKFILES.map((name) => ({ name, path: join(ctx.root, name) }))
    .filter(({ path }) => ctx.exists(path))
    .map((file) => ({ ...file, lock: JSON.parse(ctx.readFile(file.path)) }));
}

function lockVersions(lock) {
  return [lock.version, lock.packages?.['']?.version].filter((version) => version !== undefined);
}

/** Write the version in every lockfile; returns the names rewritten. */
export function syncLockfiles(ctx, version) {
  return lockfiles(ctx).map(({ name, path, lock }) => {
    lock.version = version;
    if (lock.packages?.['']) lock.packages[''].version = version;
    ctx.writeFile(path, JSON.stringify(lock, null, 2) + '\n');
    return name;
  });
}

/** The lockfiles on another version, as `<name> is at <version>`. */
export function lockProblems(ctx, version) {
  return lockfiles(ctx).flatMap(({ name, lock }) => {
    const stale = lockVersions(lock).find((found) => found !== version);
    return stale === undefined ? [] : [`${name} is at ${stale}`];
  });
}

function withoutHeadings(notes) {
  return notes.replace(/^#+ .*$/gm, '').trim();
}

/** Refuse `--apply` when it would cut a version with no notes. */
export function assertUnreleasedNotes(changelog) {
  const notes = extractReleaseNotes(changelog, 'Unreleased');
  if (withoutHeadings(notes)) return;
  throw new Error(
    'CHANGELOG.md: ## [Unreleased] is empty. Write what changed for the people who use it, then run --apply.',
  );
}

/** Commits after the last change to CHANGELOG.md that a user would notice. */
function changesAfterNotes(ctx) {
  let subjects = ctx.fixtures.commitsAfterNotes ?? [];
  if (!ctx.skipRemote) {
    const last = ctx.sh('git', ['log', '-1', '--format=%H', '--', 'CHANGELOG.md'], { allowFail: true });
    subjects = last
      ? ctx.sh('git', ['log', `${last}..HEAD`, '--no-merges', '--format=%s'], { allowFail: true }).split('\n')
      : [];
  }
  return subjects.filter((subject) => /^(feat|fix|perf)(\(.*\))?!?:/.test(subject));
}

function previousVersionWithSameNotes(changelog, version, notes) {
  return [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)]
    .map((match) => match[1])
    .find((other) => other !== version && extractReleaseNotes(changelog, other) === notes);
}

/** Refuse notes that are missing, only headings, copied, or behind the code. */
export function assertFreshNotes(ctx, changelog, version, { notesReviewed = false } = {}) {
  const notes = extractReleaseNotes(changelog, version);
  if (!notes.trim()) throw new Error(`CHANGELOG.md has no ## [${version}] body. Run --apply first.`);
  if (!withoutHeadings(notes)) throw new Error(`the notes of ${version} are empty: only headings.`);
  const twin = previousVersionWithSameNotes(changelog, version, notes);
  if (twin) throw new Error(`${version} has the same notes as ${twin}. Write what changed in ${version}.`);
  if (Object.values(parseUnreleased(changelog)).some((items) => items.length > 0)) {
    throw new Error(`## [Unreleased] still holds notes. Move them into ## [${version}] before --ship.`);
  }
  const late = notesReviewed ? [] : changesAfterNotes(ctx);
  if (late.length) {
    throw new Error(
      `the notes of ${version} are older than ${late.length} change(s):\n${late.map((s) => `  ${s}`).join('\n')}\n` +
        'Add what matters to the changelog, or pass --notes-reviewed when none of them changes anything for users.',
    );
  }
}

/** @param {ReleaseContext} ctx */
function versionAt(ctx, sha) {
  const local = ctx.sh('git', ['show', `${sha}:package.json`], { allowFail: true });
  const text = local || ctx.sh('gh', [
    'api', '-H', 'Accept: application/vnd.github.raw', `repos/{owner}/{repo}/contents/package.json?ref=${sha}`,
  ]);
  return String(JSON.parse(text).version);
}

/**
 * Runs of publish.yml, newest first, each with the version it built. A run
 * started by a Release is on the tag; a manual one is on a branch.
 * @param {ReleaseContext} ctx
 * @returns {StageRun[]}
 */
export function stageRuns(ctx) {
  if (ctx.skipRemote) return ctx.fixtures.stageRuns ?? [];
  let text;
  try {
    text = ctx.sh('gh', [
      'run', 'list', '--workflow', 'publish.yml', '--limit', '30',
      '--json', 'headBranch,headSha,status,conclusion,url',
    ]);
  } catch (err) {
    const reason = String(err?.stderr || err?.message || err).trim();
    if (/could not find any workflows|HTTP 404/i.test(reason)) return [];
    throw new Error(`could not read the runs of publish.yml, so a pending npm build cannot be ruled out: ${reason}`);
  }
  return JSON.parse(text || '[]').map((run) => {
    const tag = /^v?(\d+\.\d+\.\d+)$/.exec(run.headBranch);
    return { ...run, sha: run.headSha, version: tag ? tag[1] : versionAt(ctx, run.headSha) };
  });
}

function isNewer(version, npmLatest) {
  try {
    return !npmLatest || cmpVersion(parseVersion(version).raw, npmLatest) > 0;
  } catch {
    return false; // A prerelease build never takes the number of a stable version.
  }
}

/** Refuse while another build may hold a version number in the npm stage. */
export function assertNoPendingStage(ctx, facts, rejected = []) {
  const unpublished = stageRuns(ctx).filter(
    (run) => !facts.npmVersions.includes(run.version) && isNewer(run.version, facts.npmLatest),
  );
  const running = unpublished.find((run) => run.status !== 'completed');
  if (running) {
    throw new Error(`the publish workflow of ${running.version} is still running (${running.url}). Wait for it.`);
  }
  const pending = unpublished.find((run) => run.conclusion === 'success' && !rejected.includes(run.version));
  if (!pending) return;
  throw new Error(
    `${pending.version} (commit ${pending.sha.slice(0, 7)}) was sent to the npm stage and is not published. ` +
      'A pending build keeps its version number, and approving it publishes that old commit.\n' +
      `  1. Open https://www.npmjs.com/package/${facts.name}?activeTab=versions\n` +
      `  2. Reject the staged ${pending.version} (the operator does it, with 2FA), or approve it if it is the one to publish.\n` +
      `  3. After a rejection, run --ship again with --stage-rejected ${pending.version}`,
  );
}
