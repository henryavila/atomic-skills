/**
 * `--status`: is the release of the recorded version really finished? One line
 * per item, each read from where it lives: the default branch, GitHub, the
 * publish workflow and the npm registry.
 */
import { cmpVersion, maxVersion, parseVersion } from './semver-bump.js';
import { lockProblems, stageRuns } from './release-guards.js';

/** @typedef {import('./release.js').ReleaseContext} ReleaseContext */
/** @typedef {{ok: boolean, text: string}} Item */

/** @param {ReleaseContext} ctx */
function versionOnBranch(ctx, branch) {
  if (ctx.skipRemote) return ctx.fixtures.defaultBranchVersion ?? null;
  ctx.sh('git', ['fetch', '--quiet', 'origin', branch], { allowFail: true });
  const ref = `refs/remotes/origin/${branch}`;
  const pkg = ctx.sh('git', ['show', `${ref}:package.json`], { allowFail: true });
  if (pkg) return String(JSON.parse(pkg).version);
  const changelog = ctx.sh('git', ['show', `${ref}:CHANGELOG.md`], { allowFail: true });
  return maxVersion([...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((match) => match[1]));
}

/** @returns {Item} */
function branchItem(ctx, version, branch) {
  const found = branch ? versionOnBranch(ctx, branch) : null;
  const ok = Boolean(found) && cmpVersion(parseVersion(found).raw, version) >= 0;
  if (ok) return { ok, text: `origin/${branch} is at ${found}` };
  return {
    ok,
    text: `origin/${branch ?? '(default branch)'} is at ${found ?? 'no version'}, not ${version}: ` +
      'open the pull request of the release branch and merge it',
  };
}

/** @returns {Item} */
function actionItem(ctx, version) {
  const run = stageRuns(ctx).find((candidate) => candidate.version === version);
  if (!run) return { ok: false, text: `the publish Action has no run for ${version}` };
  const state = run.status === 'completed' ? run.conclusion : run.status;
  return { ok: state === 'success', text: `the publish Action of ${version}: ${state} (${run.url})` };
}

/** @param {ReleaseContext} ctx */
function commits(ctx, name, version) {
  if (ctx.skipRemote) return { tag: ctx.fixtures.tagCommit, npm: ctx.fixtures.npmGitHead };
  return {
    tag: ctx.sh('git', ['rev-parse', '--verify', `v${version}^{commit}`], { allowFail: true }),
    npm: ctx.npmJson(`${name}@${version}`, 'gitHead'),
  };
}

/** @returns {Item} */
function npmItem(ctx, facts, version) {
  if (!facts.npmVersions.includes(version)) {
    return {
      ok: false,
      text: `npm does not have ${version}: approve it, with 2FA, at ` +
        `https://www.npmjs.com/package/${facts.name}?activeTab=versions`,
    };
  }
  const { tag, npm } = commits(ctx, facts.name, version);
  if (tag && npm && tag !== npm) {
    return { ok: false, text: `npm ${version} was built from ${npm}, and the tag is at ${tag}` };
  }
  return { ok: true, text: `npm has ${version}` };
}

/**
 * @param {ReleaseContext} ctx
 * @param {any} facts
 * @param {string | null} branch the default branch
 * @returns {Item[]}
 */
export function releaseStatus(ctx, facts, branch) {
  const version = facts.packageVersion;
  const locks = lockProblems(ctx, version);
  const released = facts.githubReleases.includes(version);
  const items = [
    { ok: released, text: `GitHub Release v${version}${released ? '' : ' does not exist: run --ship'}` },
    branchItem(ctx, version, branch),
    { ok: !locks.length, text: locks.length ? `${locks.join(', ')}, not ${version}` : 'lockfiles in step' },
  ];
  if (facts.npmInScope) items.push(actionItem(ctx, version), npmItem(ctx, facts, version));
  return items;
}

/** @param {Item[]} items */
export function formatStatus(items) {
  return items.map(({ ok, text }) => `${ok ? 'ok     ' : 'MISSING'}  ${text}`).join('\n') + '\n';
}
