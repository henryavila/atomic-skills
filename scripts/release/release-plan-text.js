/** The plan as text: warnings and header lines. Pure, no I/O. */
import { cmpVersion, maxVersion } from './semver-bump.js';

export function buildWarnings({ npmLatest, ghTags, alreadyBumped, pkgVersion, plan }) {
  const ghLatest = maxVersion(ghTags);
  const warnings = [];
  if (npmLatest && ghLatest && cmpVersion(npmLatest, ghLatest) > 0) {
    warnings.push(
      `npm is at ${npmLatest} but GitHub latest release is ${ghLatest}. Do not backfill a GH release for ${npmLatest} — that retriggers OIDC stage of a version already on the registry.`,
    );
  }
  if (alreadyBumped) {
    warnings.push(
      `package.json already at ${pkgVersion} (ahead of npm ${npmLatest}). Classifier next from npm baseline is ${plan.next}.`,
    );
    if (pkgVersion !== plan.next) {
      warnings.push(
        `Refusing to keep package.json ${pkgVersion}: classifier wants ${plan.next} (${plan.kind}).`,
      );
    }
  }
  return warnings;
}

export function formatPlanHeader(facts) {
  const { plan } = facts;
  return [
    `${facts.name}`,
    `  package.json : ${facts.packageVersion}`,
    `  npm latest   : ${facts.npmLatest ?? '(unpublished)'}`,
    `  git tags     : ${facts.gitTags.map((v) => 'v' + v).join(', ') || '(none)'}`,
    `  gh releases  : ${facts.githubReleases.map((v) => 'v' + v).join(', ') || '(none)'}`,
    `  baseline     : ${facts.baseline}`,
    `  commits since ${facts.since}: ${facts.commits.length}`,
    '',
    `  bump         : ${plan.kind}`,
    `  next         : ${plan.next}`,
    `  breaking     : ${plan.breaking ? 'yes' : 'no'}`,
    '  reasons:',
    ...(plan.reasons.length ? plan.reasons.map((r) => `    · ${r}`) : ['    · (none)']),
  ];
}

export function formatWarnings(warnings) {
  if (!warnings.length) return [];
  const lines = ['', '  warnings:'];
  for (const w of warnings) lines.push(`    ! ${w}`);
  return lines;
}
