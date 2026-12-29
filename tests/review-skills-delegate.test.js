import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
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

  it('no skill sends work to an external model outside the delegate', () => {
    const files = filesUnder('skills').filter((rel) => !rel.includes('__pycache__'));
    const offenders = files.filter((rel) => /(?:codex|cross-model)[ -]bridge|host external model|via external model|codex critic/i.test(read(rel)));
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

  // One path only: the runner's reviewers read, the host verifies, and a fix is
  // a card of its own. These are the pieces of the reviews the host ran itself.
  const HOST_REVIEW = [
    /git stash/, /\/tmp\//, /\{\{INVESTIGATOR_TOOL\}\}/,
    /Flow [A-D]\b/, /self-loop/i, /VERIFICATION LOOP/i, /local-only/, /briefing-template/,
  ];
  const DELEGATE_ONLY = {
    'review-code': ['skills/core/review-code.md', 'skills/shared/local-review-assets/diff-capture.md'],
    // The host edits the plan, so this skill does name the edit tool.
    'review-plan': ['skills/core/review-plan.md', 'skills/shared/review-plan-assets/plan-initiative-depth.md'],
  };

  it('review-code edits no file', () => {
    assert.ok(DELEGATE_ONLY['review-code'].every((rel) => !read(rel).includes('{{REPLACE_TOOL}}')));
  });

  it('review-code takes --allow-dirty only for the ref that is checked out', () => {
    // The working tree belongs to HEAD: diffing it for another ref would review HEAD instead.
    const policy = read('skills/shared/local-review-assets/diff-capture.md')
      .split('4. **Dirty-tree policy**')[1].split('5. **Pick the right diff command')[0];
    assert.match(policy, /git rev-parse "<tip>\^\{commit\}"/);
    assert.match(policy, /is not the commit of `HEAD`[^.]*refuse/);
    assert.doesNotMatch(policy, /as scope `all` does/);
  });

  it('review-plan does not hold ground-truth to rules of the delegated review', () => {
    const body = read('skills/core/review-plan.md');
    const law = body.split('## Iron Law')[1].split('NO INTENT IN')[0];
    assert.match(law, /ground-truth/);
    const block = body.split('the block goes into')[1].split('## Red Flags')[0];
    assert.match(block, /ground-truth/);
    const [, whenNot] = read('meta/catalog.yaml').split(/\n {2}review-plan:\n/)[1].split('when_not_to_use:');
    assert.match(whenNot.split('\n').find((line) => line.includes('No delegate reviewer')), /ground-truth/);
  });

  it('both review skills say how to see the route inside a workstream', () => {
    for (const skill of ['review-code', 'review-plan']) {
      assert.match(read(`skills/core/${skill}.md`), /`--workstream <id> --show-route`/, skill);
    }
  });

  it('review-plan names no skill, script or receipt that is gone', () => {
    const text = DELEGATE_ONLY['review-plan'].map(read).join('\n');
    assert.doesNotMatch(text, /project-status|project-plan|find-unreviewed-plans|same-family remap|Sealed envelope/);
    const scripts = [...text.matchAll(/scripts\/[a-z-]+\.js/g)].map((match) => match[0]);
    assert.ok(scripts.length > 0);
    assert.deepEqual(scripts.filter((rel) => !existsSync(join(REPO_ROOT, rel))), []);
  });

  for (const [skill, files] of Object.entries(DELEGATE_ONLY)) {
    it(`${skill} has no reviewer, loop, stash or edit of its own`, () => {
      const offenders = files.flatMap((rel) => HOST_REVIEW
        .filter((piece) => piece.test(read(rel)))
        .map((piece) => `${rel}: ${piece}`));
      assert.deepEqual(offenders, []);
    });

    it(`${skill} refuses the removed modes and says what replaced them`, () => {
      const text = files.map(read).join('\n');
      assert.match(text, /`--mode=local`, `--mode=both`[^\n]*refuse/i);
      assert.match(text, /--workstream/);
    });

    it(`${skill} offers no removed mode in the catalog`, () => {
      const entry = JSON.parse(read('meta/catalog.json')).find((item) => item.id === `/atomic-skills:${skill}`);
      assert.doesNotMatch(JSON.stringify(entry), /--mode=(local|both|internal)|local\/delegate|mode picker/);
    });

    it(`${skill} names only options the runner has`, () => {
      const help = spawnSync('python3',
        [join(REPO_ROOT, 'skills/shared/delegate-assets/delegate.py'), 'review', '--help'],
        { encoding: 'utf8' }).stdout;
      const commands = files.flatMap((rel) => read(rel)
        .replace(/\$\([^)]*\)/g, '') // `$(git ... --show-toplevel)` is not an option of the runner
        .match(/delegate\.py review --kind[^`]*/g) ?? []);
      const options = new Set(commands.flatMap((command) => command.match(/--[a-z][a-z-]+/g)));
      assert.ok(options.size > 5, 'the skill shows the command');
      assert.deepEqual([...options].filter((option) => !help.includes(option)), []);
    });
  }
});
