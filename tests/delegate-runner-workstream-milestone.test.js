import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DELEGATE_PY,
  PYTHON3,
  REPO_ROOT,
  git,
  initGitRepo,
  makeFakeBin,
  readLogRecords,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

const PROGRESS_PY = join(REPO_ROOT, 'skills/shared/progress-assets/progress.py');
const REVIEWED = 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n';

describe('delegate.py workstream card linked to a milestone map card', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let cardPath;
  let reviewCardPath;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-milestone-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# card\nDo the work.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath,
      '# Review\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n');

    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      DELEGATE_GH: join(root, 'gh-not-installed'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      FAKE_STDOUT: REVIEWED,
      FAKE_LAST_MESSAGE: REVIEWED,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ws(args, env = {}, cwd = repoDir) {
    return runDelegate(['workstream', ...args], { ...baseEnv, ...env }, cwd);
  }

  function ok(args, env = {}, cwd = repoDir) {
    const res = ws(args, env, cwd);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }

  function pipeline(args, env = {}) {
    return runDelegate(['pipeline', ...args], { ...baseEnv, ...env }, repoDir);
  }

  function init(cwd = repoDir, id = 'WS') {
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', cwd, '--integration-ref', 'main'], {}, cwd);
  }

  function addCard(id, extra = [], cwd = repoDir) {
    return ws(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', `feat/${id}`, '--worktree', join(root, `wt-${id}`),
      '--card', cardPath, '--review-card', reviewCardPath, ...extra], {}, cwd);
  }

  function approve(id = 'WS') {
    const folder = join(atomicHome, 'delegate', 'workstreams', 'repo', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'inbox.jsonl'),
      `${JSON.stringify({ id: 'm-approve', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'approved' })}\n`);
    return ok(['approve', '--message', 'm-approve', '--route', 'flash',
      '--review-route', 'codex-review', '--workstream', id]);
  }

  function steps(configs) {
    const dir = mkdtempSync(join(root, 'seq-'));
    configs.forEach((cfg, index) => writeFileSync(join(dir, `step_${index}.json`),
      JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: dir };
  }

  function statusJson(cwd = repoDir) {
    return JSON.parse(ok(['status', '--workstream', 'WS', '--json'], {}, cwd).stdout);
  }

  function nextJson(cwd = repoDir) {
    return JSON.parse(ok(['next', '--workstream', 'WS', '--json'], {}, cwd).stdout);
  }

  function byId(status, id) {
    return status.items.find((item) => item.id === id);
  }

  function mapWith(cards, milestone = 'm-main') {
    return {
      schemaVersion: 1,
      id: 'project',
      title: 'Project',
      unit: 'cards',
      milestones: [{ id: milestone, title: 'Main', cards }],
    };
  }

  function writeMap(repo, map, message = 'map') {
    const dir = join(repo, '.atomic-skills');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'marcos.json'), `${JSON.stringify(map, null, 2)}\n`);
    git(repo, 'add', '.atomic-skills/marcos.json');
    git(repo, 'commit', '-q', '-m', message);
  }

  function commitSubject(subject, repo = repoDir) {
    git(repo, 'commit', '--allow-empty', '-q', '-m', subject);
  }

  function mergeSubject(repo, subject, branch) {
    git(repo, 'checkout', '-q', '-b', branch);
    git(repo, 'commit', '--allow-empty', '-q', '-m', `work ${branch}`);
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-ff', '-m', subject, branch);
  }

  function branchWithCommit(branch, subject = 'work in progress') {
    git(repoDir, 'checkout', '-q', '-b', branch);
    commitSubject(subject);
    git(repoDir, 'checkout', '-q', 'main');
  }

  it('refuses a map that cannot be read, invalid JSON, an unknown card and --deps', () => {
    init();

    let res = addCard('C1', ['--milestone-card', 'M-1']);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stderr.trim().split('\n').length, 1);
    assert.match(res.stderr, /milestone map unreadable/);

    mkdirSync(join(repoDir, '.atomic-skills'), { recursive: true });
    writeFileSync(join(repoDir, '.atomic-skills/marcos.json'), '{not json\n');
    git(repoDir, 'add', '.atomic-skills/marcos.json');
    git(repoDir, 'commit', '-q', '-m', 'broken map');
    res = addCard('C2', ['--milestone-card', 'M-1']);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stderr.trim().split('\n').length, 1);
    assert.match(res.stderr, /milestone map unreadable/);

    writeMap(repoDir, mapWith([{ id: 'M-1', size: 'P' }]));
    res = addCard('C3', ['--milestone-card', 'M-2']);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stderr.trim().split('\n').length, 1);
    assert.match(res.stderr, /milestone card M-2 not in the map/);

    assert.equal(ws(['add', 'inbox', '--id', 'IN1', '--title', 't', '--text', 'x']).status, 0);
    res = addCard('C4', ['--milestone-card', 'M-1', '--deps', 'IN1']);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stderr.trim().split('\n').length, 1);
    assert.match(res.stderr, /--deps cannot be given with --milestone-card/);

    const added = addCard('C5', ['--milestone-card', 'M-1']);
    assert.equal(added.status, 0, added.stderr);
    assert.deepEqual(statusJson().items.map((item) => item.id), ['IN1', 'C5']);
  });

  it('blocks a linked card on an open map dependency until a subject names it', () => {
    init();
    writeMap(repoDir, mapWith([
      { id: 'M-1', size: 'P', deps: ['M-0'] },
      { id: 'M-0', size: 'P' },
    ]));
    const added = addCard('C-link', ['--milestone-card', 'M-1']);
    assert.equal(added.status, 0, added.stderr);

    assert.equal(byId(statusJson(), 'C-link').blocked, true);
    const refused = pipeline(['--workstream', 'WS', '--item', 'C-link', '--confirmed']);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /blocked by open deps: M-0/);
    assert.equal(existsSync(join(root, 'wt-C-link')), false);

    commitSubject('feat: merge M-0');
    const unblocked = byId(statusJson(), 'C-link');
    assert.equal(unblocked.blocked, false);
    assert.equal(unblocked.state, 'written');
  });

  it('integrates a linked card by match when its branch is not integrated', () => {
    init();
    writeMap(repoDir, {
      schemaVersion: 1,
      id: 'project',
      title: 'Project',
      unit: 'cards',
      milestones: [{ id: 'm-match', title: 'Match', cards: [
        { id: 'M-MATCH', size: 'P', match: 'feature one' },
      ] }],
    });
    const added = addCard('C-match', ['--milestone-card', 'M-MATCH']);
    assert.equal(added.status, 0, added.stderr);
    branchWithCommit('feat/C-match');
    commitSubject('feat: feature one delivered');

    const item = byId(statusJson(), 'C-match');
    assert.equal(item.blocked, false);
    assert.equal(item.state, 'integrated');
  });

  it('integrates a linked card by done when its branch is not integrated', () => {
    init();
    writeMap(repoDir, {
      schemaVersion: 1,
      id: 'project',
      title: 'Project',
      unit: 'cards',
      milestones: [{ id: 'm-done', title: 'Done', cards: [
        { id: 'M-DONE', size: 'P', done: 'squashed in abc' },
      ] }],
    });
    const added = addCard('C-done', ['--milestone-card', 'M-DONE']);
    assert.equal(added.status, 0, added.stderr);
    branchWithCommit('feat/C-done');
    commitSubject('feat: unrelated delivery');

    const item = byId(statusJson(), 'C-done');
    assert.equal(item.blocked, false);
    assert.equal(item.state, 'integrated');
  });

  it('integrates a linked card by branch tip', () => {
    init();
    writeMap(repoDir, mapWith([{ id: 'M-TIP', size: 'P' }]));
    const added = addCard('C-tip', ['--milestone-card', 'M-TIP']);
    assert.equal(added.status, 0, added.stderr);
    git(repoDir, 'branch', 'feat/C-tip');

    const item = byId(statusJson(), 'C-tip');
    assert.equal(item.blocked, false);
    assert.equal(item.state, 'integrated');
  });

  it('says the map is unreadable or the card is missing instead of crashing', () => {
    init();
    writeMap(repoDir, mapWith([{ id: 'M-1', size: 'P' }]));
    assert.equal(addCard('C-map', ['--milestone-card', 'M-1']).status, 0);

    git(repoDir, 'rm', '-q', '.atomic-skills/marcos.json');
    git(repoDir, 'commit', '-q', '-m', 'drop the map');
    let item = byId(statusJson(), 'C-map');
    assert.equal(item.blocked, true);
    assert.equal(item.blocked_reason, 'milestone map unreadable');
    assert.notEqual(item.state, 'integrated');
    assert.match(ok(['status']).stdout, /milestone map unreadable/);
    const blockedNext = nextJson().blocked.find((entry) => entry.item === 'C-map');
    assert.equal(blockedNext.reason, 'milestone map unreadable');

    writeMap(repoDir, mapWith([{ id: 'OTHER', size: 'P' }]), 'map without the card');
    item = byId(statusJson(), 'C-map');
    assert.equal(item.blocked, true);
    assert.equal(item.blocked_reason, 'milestone card M-1 not in the map');
    assert.match(ok(['status']).stdout, /milestone card M-1 not in the map/);
  });

  it('never blocks a dropped linked card when the map is unreadable', () => {
    init();
    writeMap(repoDir, mapWith([{ id: 'M-1', size: 'P' }]));
    assert.equal(addCard('C-drop', ['--milestone-card', 'M-1']).status, 0);
    ok(['drop', 'C-drop', '--reason', 'not needed']);
    git(repoDir, 'rm', '-q', '.atomic-skills/marcos.json');
    git(repoDir, 'commit', '-q', '-m', 'drop the map');

    const item = byId(statusJson(), 'C-drop');
    assert.equal(item.state, 'dropped');
    assert.equal(item.blocked, false);
    assert.equal(item.blocked_reason, undefined);
    assert.equal(nextJson().blocked.some((entry) => entry.item === 'C-drop'), false);
  });

  it('refuses --milestone on a linked card and keeps it on an unlinked one', () => {
    init();
    writeMap(repoDir, mapWith([{ id: 'M-1', size: 'P' }], 'm-one'));
    assert.equal(addCard('C-link', ['--milestone-card', 'M-1']).status, 0);
    assert.equal(addCard('C-plain').status, 0);
    approve();

    const refused = pipeline(['--workstream', 'WS', '--item', 'C-link',
      '--milestone', 'm-explicit', '--confirmed', '--out', join(root, 'out-refused')]);
    assert.equal(refused.status, 2, refused.stderr);
    assert.equal(refused.stderr.trim().split('\n').length, 1);
    assert.match(refused.stderr,
      /--milestone cannot be given with --workstream; the item fills it/);
    assert.equal(existsSync(join(root, 'wt-C-link')), false);

    const plain = pipeline(['--workstream', 'WS', '--item', 'C-plain',
      '--milestone', 'm-explicit', '--confirmed', '--out', join(root, 'out-plain')],
    steps([{ FAKE_COMMIT_FILE: 'plain.txt' }, {}]));
    assert.equal(plain.status, 0, plain.stderr);
    const record = readLogRecords(atomicHome)
      .filter((entry) => entry.kind === 'pipeline' && entry.id === 'C-plain').at(-1);
    assert.equal(record.milestone, 'm-explicit');
  });

  it('records the containing milestone on the run of a linked card and null without one', () => {
    init();
    writeMap(repoDir, mapWith([{ id: 'M-1', size: 'P' }], 'm-one'));
    assert.equal(addCard('C-link', ['--milestone-card', 'M-1']).status, 0);
    assert.equal(addCard('C-plain').status, 0);
    approve();

    const linked = pipeline(['--workstream', 'WS', '--item', 'C-link', '--confirmed',
      '--out', join(root, 'out-link')], steps([{ FAKE_COMMIT_FILE: 'linked.txt' }, {}]));
    assert.equal(linked.status, 0, linked.stderr);
    const plain = pipeline(['--workstream', 'WS', '--item', 'C-plain', '--confirmed',
      '--out', join(root, 'out-plain')], steps([{ FAKE_COMMIT_FILE: 'plain.txt' }, {}]));
    assert.equal(plain.status, 0, plain.stderr);

    const records = readLogRecords(atomicHome).filter((record) => record.kind === 'pipeline');
    const linkedRecord = records.filter((record) => record.id === 'C-link').at(-1);
    const plainRecord = records.filter((record) => record.id === 'C-plain').at(-1);
    assert.equal(linkedRecord.milestone, 'm-one');
    assert.equal(plainRecord.milestone, null);
  });

  it('uses the same card function as progress for a hyphenated id in another case', () => {
    const project = join(root, 'shared-project');
    mkdirSync(project, { recursive: true });
    initGitRepo(project);
    writeMap(project, {
      schemaVersion: 1,
      id: 'shared',
      title: 'Shared',
      unit: 'cards',
      milestones: [{ id: 'm-d-03', title: 'D-03', cards: [{ id: 'D-03', size: 'P' }] }],
    });
    mergeSubject(project, 'Merge app-desktop/d-03: x', 'feat-d03');

    const progressHome = join(root, 'progress-home');
    const progressAtomic = join(root, 'progress-atomic-home');
    mkdirSync(progressHome, { recursive: true });
    const progressEnv = {
      ...baseEnv,
      HOME: progressHome,
      ATOMIC_SKILLS_HOME: progressAtomic,
      DELEGATE_PY,
    };
    const added = spawnSync(PYTHON3, [PROGRESS_PY, 'add', project, '--ref', 'main'], {
      encoding: 'utf8', env: progressEnv,
    });
    assert.equal(added.status, 0, added.stderr);
    const collected = spawnSync(PYTHON3, [PROGRESS_PY, 'status', '--json'], {
      encoding: 'utf8', env: progressEnv,
    });
    assert.equal(collected.status, 0, collected.stderr);
    const panel = JSON.parse(collected.stdout);
    const row = panel.projects.find((entry) => entry.id === 'shared');
    const milestone = row.milestones.find((entry) => entry.marco === 'm-d-03');
    assert.equal(milestone.prontos, 1);
    assert.equal(milestone.pct, 100);

    init(project);
    const linked = addCard('C-D', ['--milestone-card', 'D-03'], project);
    assert.equal(linked.status, 0, linked.stderr);
    const item = byId(statusJson(project), 'C-D');
    assert.equal(item.blocked, false);
    assert.ok(['integrated', 'clean'].includes(item.state), item.state);
    assert.equal(readFileSync(join(project, '.atomic-skills/marcos.json'), 'utf8').includes('D-03'), true);
  });
});
