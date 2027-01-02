import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git, initGitRepo, makeFakeBin, runDelegate } from './helpers/delegate-runner-kit.js';

// The commands skills/core/workstream.md and batch.md print, run in their
// order: init, add card, start, the card with its review, pr, close.
const CLEAN = 'Reviewed the diff; no findings.\nFINDINGS 0\n';
const GH = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = process.env.FAKE_PR_STATE;
const now = fs.existsSync(state) ? fs.readFileSync(state, 'utf8') : '';
if (args[1] === 'list') {
  const row = { number: 7, state: now, url: 'https://example.test/pr/7', mergeable: 'MERGEABLE',
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] };
  console.log(JSON.stringify(now ? [row] : []));
} else if (args[1] === 'create') {
  fs.writeFileSync(state, 'OPEN');
  console.log('https://example.test/pr/7');
} else if (args[1] === 'merge') {
  const run = (...rest) => execFileSync('git', ['-C', process.env.FAKE_HOST_CLONE, ...rest]);
  run('fetch', '-q', 'origin');
  run('merge', '-q', '--no-ff', '-m', 'Merge pull request #7', 'origin/feat/c1');
  run('push', '-q', 'origin', 'HEAD:main');
  fs.writeFileSync(state, 'MERGED');
}
`;

describe('the operator journey through /atomic-skills:workstream', () => {
  let root;
  let repoDir;
  let home;
  let env;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-ws-journey-')));
    repoDir = join(root, 'repo');
    home = join(root, 'repo-delegate', 'WS');
    for (const name of ['repo', 'atomic-home', 'empty-home']) mkdirSync(join(root, name));
    initGitRepo(repoDir);
    git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    git(repoDir, 'remote', 'add', 'origin', join(root, 'origin.git'));
    git(repoDir, 'push', '-q', 'origin', 'HEAD:main');
    git(repoDir, 'fetch', '-q', 'origin');
    git(root, 'clone', '-q', join(root, 'origin.git'), 'host');
    // A fetch or merge may leave git maintenance writing in the background
    // while afterEach removes the folder.
    for (const name of ['repo', 'host', 'origin.git']) {
      git(join(root, name), 'config', 'maintenance.auto', 'false');
      git(join(root, name), 'config', 'gc.auto', '0');
      git(join(root, name), 'config', 'receive.autogc', 'false');
    }
    const { binDir } = makeFakeBin(root);
    const gh = join(root, 'fake-gh');
    writeFileSync(gh, GH);
    chmodSync(gh, 0o755);
    env = {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: join(root, 'atomic-home'),
      DELEGATE_GH: gh,
      FAKE_PR_STATE: join(root, 'pr-state'),
      FAKE_HOST_CLONE: join(root, 'host'),
      DELEGATE_PEAK_WINDOWS: '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      FAKE_STDOUT: CLEAN,
      FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function ok(args, extra = {}) {
    const res = runDelegate(args, { ...env, ...extra }, repoDir);
    assert.equal(res.status, 0, `${args.join(' ')}\n${res.stderr || res.stdout}`);
    return res.stdout;
  }

  const ws = (...args) => ok(['workstream', ...args]);
  const say = (text) => JSON.parse(ws('say', '--text', text, '--json')).id;
  const status = () => JSON.parse(ws('status', '--json'));
  const card = () => status().items.find((item) => item.id === 'C1');

  function answer(ci, text, step) {
    assert.equal(card().ci ?? card().state, ci);
    assert.match(ws('advance', 'C1', '--message', say(text), '--step', step), new RegExp(`advanced C1: ${step}`));
  }

  function events() {
    const dir = join(home, '.atomic-skills', 'workstreams', 'WS', 'events');
    return readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')));
  }

  function prepareCard() {
    const cardPath = join(root, 'card.md');
    const reviewCard = join(root, 'review-card.md');
    writeFileSync(cardPath, '# card C1\nDo the work.\n');
    writeFileSync(reviewCard, '# Review\nReview the diff `git diff {{DIFF_RANGE}}`\nFINDINGS 0\n');
    ws('add', 'card', '--id', 'C1', '--title', 'card C1', '--role', 'implement', '--route', 'flash',
      '--review-route', 'codex-review', '--gate', 'true', '--branch', 'feat/c1',
      '--worktree', join(root, 'repo-delegate', 'c1'), '--card', cardPath, '--review-card', reviewCard);
  }

  function runCard() {
    const seq = join(root, 'seq');
    mkdirSync(seq);
    writeFileSync(join(seq, 'step_0.json'), JSON.stringify({ FAKE_COMMIT_FILE: 'feature.txt' }));
    writeFileSync(join(seq, 'step_1.json'), JSON.stringify({ FAKE_LAST_MESSAGE: CLEAN }));
    ok(['pipeline', '--workstream', 'WS', '--item', 'C1'], { FAKE_SEQ_DIR: seq });
  }

  // The review of the plan, as the skill asks before it shows the table.
  function reviewPlan() {
    const printed = ws('plan').trim().split('\n').at(-1).split(' ');
    const words = printed.slice(printed.indexOf('review'));
    ok(words);
    ws('plan', '--reviewed', words[words.indexOf('--id') + 1]);
  }

  it('goes from init to close with one yes for the route and one per pull request step', () => {
    ws('init', 'WS', '--goal', 'ship it', '--done-when', 'tests pass', '--create-home',
      '--plan-review-route', 'codex-review');
    prepareCard();
    const refused = runDelegate(['pipeline', '--workstream', 'WS', '--item', 'C1'], env, repoDir);
    assert.notEqual(refused.status, 0, 'no card runs before start');
    reviewPlan();

    const yes = say('yes to the table');
    ws('batch', 'open', '1', '--state', join(home, 'STATE.md'), '--weekly-pct', '10', '--item', 'C1');
    ws('approve', '--message', yes, '--route', 'flash', '--review-route', 'codex-review');
    runCard();

    answer('no_pr', 'yes, push it', 'opened_pr');
    answer('ci_green', 'yes, merge it', 'merged');
    assert.equal(card().ci, 'merged');
    git(home, 'fetch', '-q');
    answer('integrated', 'yes, clean it', 'cleaned');
    assert.equal(existsSync(join(root, 'repo-delegate', 'c1')), false);

    assert.match(ws('batch', 'close', '--weekly-pct', '12'), /^LEVA 1 FECHADA\. Agora: \/clear$/m);
    ws('close');
    const kinds = events().map((event) => event.type);
    assert.equal(kinds.filter((kind) => kind === 'approved').length, 1);
    assert.equal(kinds.filter((kind) => kind === 'advanced').length, 3);
    assert.ok(kinds.includes('workstream_closed'));
  });
});
