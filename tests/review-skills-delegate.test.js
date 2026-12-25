import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// review-code and review-plan reach their reviewers through `delegate.py
// review`. The envelope they had before (codex-bridge-assets, its provider
// leaves, the mode picker and the model picker) was removed; these guards fail
// when any of it comes back.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
const REMOVED_NAMES = [
  'codex-bridge-assets',
  'envelope-orchestration',
  'review-mode-ux',
  'host-default-external',
  'resolveReviewRoute',
  'external-both-merge',
  'merge-external-both',
  'resolve-review-model',
];

function filesUnder(rel) {
  const root = join(REPO_ROOT, rel);
  const out = [];
  for (const name of readdirSync(root)) {
    const abs = join(root, name);
    if (statSync(abs).isDirectory()) out.push(...filesUnder(relative(REPO_ROOT, abs)));
    else out.push(relative(REPO_ROOT, abs));
  }
  return out;
}

describe('review skills run their reviewers through the delegate', () => {
  for (const [skill, kind] of [['review-code', 'code'], ['review-plan', 'plan']]) {
    it(`${skill} calls delegate.py review --kind ${kind}`, () => {
      // Execute
      const body = read(`skills/core/${skill}.md`);

      // Validate
      assert.match(body, new RegExp(`delegate\\.py review --kind ${kind}`));
      assert.match(body, /--show-route/);
    });
  }

  it('no skill file names the removed review envelope', () => {
    // Prepare
    const files = filesUnder('skills').filter((rel) => !rel.includes('__pycache__'));

    // Execute
    const offenders = files.flatMap((rel) => REMOVED_NAMES
      .filter((name) => read(rel).includes(name))
      .map((name) => `${rel}: ${name}`));

    // Validate
    assert.deepEqual(offenders, []);
  });

  it('the envelope assets and helpers are gone from the package', () => {
    // Execute
    const present = [
      'skills/shared/codex-bridge-assets',
      'src/cross-model-host-default.js',
      'src/external-both-merge.js',
      'scripts/merge-external-both.js',
      'src/resolve-review-model.js',
      'scripts/list-review-models.js',
    ].filter((rel) => existsSync(join(REPO_ROOT, rel)));

    // Validate
    assert.deepEqual(present, []);
  });
});
