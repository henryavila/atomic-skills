import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import {
  git,
  initGitRepo,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

// What init records of the plan review and of the project's quality gate.
const CHECKS = { plan_review: 'off', quality_gate: { state: 'absent', command: null } };

describe('delegate.py workstream store', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    baseEnv = {
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ws(args, env = {}, cwd = repoDir) {
    return runDelegate(['workstream', ...args], { ...baseEnv, ...env }, cwd);
  }

  function statusJson(id, env = {}, cwd = repoDir) {
    const res = ws(['status', '--workstream', id, '--json'], env, cwd);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  function wsFolder(id, home = repoDir) {
    return join(home, '.atomic-skills', 'workstreams', id);
  }

  function eventsDir(id, home = repoDir) {
    return join(wsFolder(id, home), 'events');
  }

  function eventNames(id, home = repoDir) {
    return readdirSync(eventsDir(id, home)).sort();
  }

  function readEvent(id, name, home = repoDir) {
    return JSON.parse(readFileSync(join(eventsDir(id, home), name), 'utf8'));
  }

  function snapshot(id) {
    return {
      head: git(repoDir, 'rev-parse', 'HEAD'),
      events: eventNames(id),
    };
  }

  function writeRawEvent(id, name, payload, home = repoDir) {
    writeFileSync(join(eventsDir(id, home), name),
      typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  function readStatus(id) {
    return statusJson(id);
  }

  function initArgs() {
    return ['init', 'WS1', '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', repoDir];
  }

  it('init writes the registry, one event and a commit that touches only the workstream folder', () => {
    writeFileSync(join(repoDir, 'README.md'), 'changed by the operator\n');
    writeFileSync(join(repoDir, 'staged.txt'), 'staged by the operator\n');
    git(repoDir, 'add', 'staged.txt');

    const res = ws([...initArgs(), '--integration-ref', 'origin/trunk', '--max-parallel', '3'],
      { ATOMIC_SKILLS_SESSION: 'session-1' });
    assert.equal(res.status, 0, res.stderr);

    const homeJson = join(atomicHome, 'delegate', 'workstreams', 'repo', 'WS1', 'home.json');
    assert.ok(existsSync(homeJson), 'registry home.json exists');
    const registry = JSON.parse(readFileSync(homeJson, 'utf8'));
    assert.equal(registry.home, repoDir);
    assert.ok(registry.created);

    const names = eventNames('WS1');
    assert.equal(names.length, 1);
    assert.match(names[0], /^\d{8}T\d{6}\d{6}Z-[0-9a-f]{8}\.json$/);
    const event = readEvent('WS1', names[0]);
    assert.equal(event.type, 'workstream_created');
    assert.equal(event.session, 'session-1');
    assert.equal(event.machine, hostname().split('.')[0]);
    assert.deepEqual(event.data, {
      goal: 'ship it',
      done_when: 'tests pass',
      integration_ref: 'origin/trunk',
      policy: { max_parallel: 3, push: 'manual', store_messages: false, agent_does: [], ...CHECKS },
    });

    const touched = git(repoDir, 'show', '--name-only', '--format=', 'HEAD')
      .split('\n').filter(Boolean).sort();
    assert.deepEqual(touched, [
      '.atomic-skills/workstreams/WS1/STATUS.md',
      `.atomic-skills/workstreams/WS1/events/${names[0]}`,
    ]);

    const porcelain = git(repoDir, 'status', '--porcelain').split('\n');
    assert.ok(porcelain.includes('M README.md'));
    assert.ok(porcelain.includes('A  staged.txt'));

    const status = statusJson('WS1');
    assert.equal(status.id, 'WS1');
    assert.equal(status.goal, 'ship it');
    assert.equal(status.done_when, 'tests pass');
    assert.equal(status.integration_ref, 'origin/trunk');
    assert.deepEqual(status.policy, { max_parallel: 3, push: 'manual', store_messages: false, agent_does: [], ...CHECKS });
    assert.equal(status.home, repoDir);
    assert.deepEqual(status.items, []);
    assert.deepEqual(status.skipped_events, []);
    assert.equal(status.unpushed, null);
  });

  it('init refuses a duplicate id, a bad id and a bad policy, and exits 2 outside git', () => {
    assert.equal(ws(initArgs()).status, 0);

    const duplicate = ws(initArgs());
    assert.equal(duplicate.status, 2);
    assert.equal(duplicate.stderr.trim().split('\n').length, 1);

    const badId = ws(['init', 'bad/id', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off', '--home', repoDir]);
    assert.equal(badId.status, 2);
    assert.equal(badId.stderr.trim().split('\n').length, 1);

    const badParallel = ws(['init', 'WS2', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--home', repoDir, '--max-parallel', '0']);
    assert.equal(badParallel.status, 2);
    assert.equal(badParallel.stderr.trim().split('\n').length, 1);

    const wtRel = join(root, 'wt-rel');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/rel', wtRel);
    const relative = ws(['init', 'WSR', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off', '--home', '.'],
      {}, wtRel);
    assert.equal(relative.status, 0, relative.stderr);

    const otherRepo = join(root, 'other-repo');
    mkdirSync(otherRepo, { recursive: true });
    initGitRepo(otherRepo);
    const otherRepoRes = ws(['init', 'WSX', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--home', otherRepo]);
    assert.equal(otherRepoRes.status, 2);
    assert.equal(otherRepoRes.stderr.trim().split('\n').length, 1);

    const missingHome = ws(['init', 'WSY', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--home', join(root, 'missing')]);
    assert.equal(missingHome.status, 2);
    assert.equal(missingHome.stderr.trim().split('\n').length, 1);

    const outside = ws(['status', '--workstream', 'WS1', '--json'], {}, emptyHome);
    assert.equal(outside.status, 2);
    assert.equal(outside.stderr.trim().split('\n').length, 1);
    assert.equal(outside.stdout, '');
  });

  it('add round-trips all five item types through status --json', () => {
    assert.equal(ws(initArgs()).status, 0);
    const card = join(root, 'card.md');
    const reviewCard = join(root, 'review.md');
    writeFileSync(card, '# card body\n');
    writeFileSync(reviewCard, '# review body\n');

    const inbox = ws(['add', 'inbox', '--id', 'IN1', '--title', 'new tip', '--text', 'a message']);
    assert.equal(inbox.status, 0, inbox.stderr);

    const cardRes = ws(['add', 'card', '--id', 'C1', '--title', 'do the work',
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'npm test', '--branch', 'feat/c1', '--worktree', '../c1',
      '--files', 'src/*', '--files', 'docs/*',
      '--card', card, '--review-card', reviewCard, '--deps', 'IN1']);
    assert.equal(cardRes.status, 0, cardRes.stderr);

    const decision = ws(['add', 'decision', '--id', 'D1', '--title', 'which one',
      '--option', 'alpha', '--option', 'beta', '--recommendation', 'alpha', '--every-round']);
    assert.equal(decision.status, 0, decision.stderr);

    const wait = ws(['add', 'wait', '--id', 'W1', '--title', 'wait for a date',
      '--until-date', '2026-12-01']);
    assert.equal(wait.status, 0, wait.stderr);

    const waitItem = ws(['add', 'wait', '--id', 'W2', '--title', 'wait for an item',
      '--until-item', 'IN1']);
    assert.equal(waitItem.status, 0, waitItem.stderr);

    const task = ws(['add', 'operator_task', '--id', 'O1', '--title', 'sign the form']);
    assert.equal(task.status, 0, task.stderr);

    const status = readStatus('WS1');
    assert.deepEqual(status.items.map((item) => item.id),
      ['IN1', 'C1', 'D1', 'W1', 'W2', 'O1']);
    const byId = Object.fromEntries(status.items.map((item) => [item.id, item]));
    assert.equal(byId.IN1.type, 'inbox');
    assert.equal(byId.IN1.text, 'a message');
    assert.equal(byId.C1.type, 'card');
    assert.equal(byId.C1.role, 'implement');
    assert.equal(byId.C1.route, 'flash');
    assert.equal(byId.C1.review_route, 'codex-review');
    assert.equal(byId.C1.gate, 'npm test');
    assert.equal(byId.C1.branch, 'feat/c1');
    assert.equal(byId.C1.worktree, '../c1');
    assert.deepEqual(byId.C1.files, ['src/*', 'docs/*']);
    assert.deepEqual(byId.C1.deps, ['IN1']);
    assert.equal(byId.D1.type, 'decision');
    assert.deepEqual(byId.D1.options, ['alpha', 'beta']);
    assert.equal(byId.D1.recommendation, 'alpha');
    assert.equal(byId.D1.every_round, true);
    assert.equal(byId.W1.until_date, '2026-12-01');
    assert.equal(byId.W2.until_item, 'IN1');
    assert.equal(byId.O1.type, 'operator_task');

    assert.equal(readFileSync(join(wsFolder('WS1'), 'cards', 'C1.md'), 'utf8'), '# card body\n');
    assert.equal(readFileSync(join(wsFolder('WS1'), 'cards', 'C1.review.md'), 'utf8'),
      '# review body\n');
    const lastAdd = git(repoDir, 'show', '--name-only', '--format=', 'HEAD')
      .split('\n').filter(Boolean).sort();
    assert.deepEqual(lastAdd, [
      '.atomic-skills/workstreams/WS1/STATUS.md',
      `.atomic-skills/workstreams/WS1/events/${eventNames('WS1').pop()}`,
    ]);
    const c1EventName = eventNames('WS1').find((name) => {
      const event = readEvent('WS1', name);
      return event.type === 'item_created' && event.data.item.id === 'C1';
    });
    assert.ok(c1EventName, 'C1 item_created event exists');
    const c1EventPath = `.atomic-skills/workstreams/WS1/events/${c1EventName}`;
    const cardCommit = git(repoDir, 'log', '--format=%H', '-1', '--', c1EventPath);
    const cardNames = git(repoDir, 'show', '--name-only', '--format=', cardCommit)
      .split('\n').filter(Boolean);
    assert.ok(cardNames.includes(c1EventPath), 'the C1 event is in the commit');
    assert.ok(cardNames.includes('.atomic-skills/workstreams/WS1/cards/C1.md'));
    assert.ok(cardNames.includes('.atomic-skills/workstreams/WS1/cards/C1.review.md'));

    const text = ws(['status', '--workstream', 'WS1']);
    assert.equal(text.status, 0, text.stderr);
    const lines = text.stdout.trim().split('\n');
    assert.equal(lines[0], 'goal: ship it');
    assert.equal(lines[1], 'done-when: tests pass');
    assert.equal(lines[2], 'route: not approved');
    assert.equal(lines[3], 'IN1\tinbox\tnew tip\tuntriaged');
    assert.equal(lines[8], 'O1\toperator_task\tsign the form\topen');
    assert.match(lines[9], /^untriaged messages: /);
    assert.match(lines[10], /^skipped events: 0/);
  });

  it('each invalid item exits 2 and writes no event and no commit', () => {
    assert.equal(ws(initArgs()).status, 0);
    assert.equal(ws(['add', 'inbox', '--id', 'IN1', '--title', 'tip', '--text', 'x']).status, 0);
    const before = snapshot('WS1');

    const cases = [
      ['add', 'nope', '--id', 'X1', '--title', 't'],
      ['add', 'inbox', '--id', 'bad/id', '--title', 't', '--text', 'x'],
      ['add', 'inbox', '--id', 'IN1', '--title', 't', '--text', 'x'],
      ['add', 'inbox', '--id', 'X2', '--title', 't', '--text', 'x', '--role', 'implement'],
      ['add', 'inbox', '--id', 'X3', '--title', 't', '--text', 'x', '--deps', 'NOPE'],
      ['add', 'card', '--id', 'X4', '--title', 't', '--role', 'implement',
        '--route', 'flash', '--review-route', 'codex-review', '--gate', 'g',
        '--branch', 'b', '--worktree', 'w', '--until-date', '2026-12-01'],
      ['add', 'card', '--id', 'X5', '--title', 't', '--role', 'implement',
        '--route', 'flash', '--review-route', 'codex-review', '--gate', 'g',
        '--branch', 'b'],
      ['add', 'card', '--id', 'X5B', '--title', 't', '--role', 'unknown',
        '--route', 'flash', '--review-route', 'codex-review', '--gate', 'g',
        '--branch', 'b', '--worktree', 'w'],
      ['add', 'wait', '--id', 'X6', '--title', 't'],
      ['add', 'wait', '--id', 'X7', '--title', 't', '--until-date', '2026-12-01',
        '--condition', 'done'],
      ['add', 'wait', '--id', 'X8', '--title', 't', '--until-item', 'NOPE'],
      ['add', 'wait', '--id', 'X9', '--title', 't', '--until-date', 'not-a-date'],
      ['add', 'wait', '--id', 'X9B', '--title', 't', '--until-date', '2026-13-40'],
      ['add', 'card', '--id', 'X9C', '--title', 't', '--role', 'fix',
        '--route', 'flash', '--review-route', 'codex-review', '--gate', 'g',
        '--branch', 'b', '--worktree', 'w', '--card', '/nope.md'],
      ['add', 'decision', '--id', 'X10', '--title', 't', '--option', 'alpha',
        '--recommendation', 'alpha'],
      ['add', 'inbox', '--id', 'X11', '--title', 't', '--text', 'x', '--card', '/nope.md'],
    ];
    for (const args of cases) {
      const res = ws(args);
      assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr}`);
      assert.ok(res.stderr.trim().length > 0);
      const after = snapshot('WS1');
      assert.equal(after.head, before.head, args.join(' '));
      assert.deepEqual(after.events, before.events, args.join(' '));
    }
  });

  it('a dependency cycle exits 2 and writes nothing', () => {
    assert.equal(ws(initArgs()).status, 0);
    const base = {
      id: '', at: '2026-01-01T00:00:00+00:00', machine: 'm', session: null,
      type: 'item_created',
    };
    writeRawEvent('WS1', '20990101T000000000001Z-00000001.json', {
      ...base, id: '00000001',
      data: { item: { id: 'A', type: 'inbox', title: 'a', origin: null, deps: ['B'] } },
    });
    writeRawEvent('WS1', '20990101T000000000002Z-00000002.json', {
      ...base, id: '00000002',
      data: { item: { id: 'B', type: 'inbox', title: 'b', origin: null, deps: ['A'] } },
    });
    const before = snapshot('WS1');
    const res = ws(['add', 'operator_task', '--id', 'C1', '--title', 'c', '--deps', 'A']);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /cycle/i);
    const after = snapshot('WS1');
    assert.equal(after.head, before.head);
    assert.deepEqual(after.events, before.events);
  });

  it('from a linked worktree add and status act on the home worktree folder', () => {
    assert.equal(ws(initArgs()).status, 0);
    const linked = join(root, 'linked');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/linked', linked);
    const linkedBefore = eventNames('WS1', linked);

    const added = ws(['add', 'inbox', '--id', 'L1', '--title', 'from linked',
      '--text', 'linked message'], {}, linked);
    assert.equal(added.status, 0, added.stderr);

    const homeNames = eventNames('WS1');
    assert.equal(homeNames.length, 2);
    assert.deepEqual(eventNames('WS1', linked), linkedBefore);
    const status = statusJson('WS1', {}, linked);
    assert.deepEqual(status.items.map((item) => item.id), ['L1']);
    assert.equal(status.home, repoDir);
  });

  it('a corrupt or typeless event is listed in skipped_events and the rest still loads', () => {
    assert.equal(ws(initArgs()).status, 0);
    assert.equal(ws(['add', 'inbox', '--id', 'IN1', '--title', 'tip', '--text', 'x']).status, 0);
    writeRawEvent('WS1', '20990101T000000000001Z-00000001.json', '{not json');
    writeRawEvent('WS1', '20990101T000000000002Z-00000002.json', {
      id: '00000002', at: '2026-01-01T00:00:00+00:00', machine: 'm', session: null, data: {},
    });

    const status = readStatus('WS1');
    assert.deepEqual(status.skipped_events, [
      '20990101T000000000001Z-00000001.json',
      '20990101T000000000002Z-00000002.json',
    ]);
    assert.deepEqual(status.items.map((item) => item.id), ['IN1']);
  });

  it('status counts unpushed commits touching the folder and returns null without an upstream', () => {
    const remote = join(root, 'remote.git');
    execFileSync('git', ['init', '--bare', '-q', remote]);
    git(repoDir, 'remote', 'add', 'origin', remote);
    git(repoDir, 'push', '-q', '-u', 'origin', 'main');

    assert.equal(ws(initArgs()).status, 0);
    assert.equal(readStatus('WS1').unpushed, 1);
    git(repoDir, 'push', '-q', 'origin', 'main');
    assert.equal(readStatus('WS1').unpushed, 0);
  });

  it('a failed commit exits 1, reports git, and leaves the event on disk', () => {
    git(repoDir, 'config', 'commit.gpgsign', 'true');
    git(repoDir, 'config', 'gpg.program', join(root, 'missing-gpg'));
    const before = git(repoDir, 'rev-parse', 'HEAD');
    const res = ws(initArgs());
    assert.equal(res.status, 1, res.stderr);
    assert.ok(res.stderr.trim().length > 0);
    assert.equal(git(repoDir, 'rev-parse', 'HEAD'), before);
    assert.equal(eventNames('WS1').length, 1);
  });

  it('add picks the workstream from the flag, the environment, or the only open one', () => {
    const wt1 = join(root, 'wt1');
    const wt2 = join(root, 'wt2');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws1', wt1);
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws2', wt2);
    assert.equal(ws(['init', 'WS1', '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', wt1]).status, 0);
    assert.equal(ws(['init', 'WS2', '--goal', 'g2', '--done-when', 'd2', '--plan-review', 'off',
      '--home', wt2]).status, 0);

    const ambiguous = ws(['add', 'inbox', '--id', 'A1', '--title', 't', '--text', 'x']);
    assert.equal(ambiguous.status, 2);
    assert.match(ambiguous.stderr, /WS1/);
    assert.match(ambiguous.stderr, /WS2/);

    const viaEnv = ws(['add', 'inbox', '--id', 'A2', '--title', 't', '--text', 'x'],
      { ATOMIC_SKILLS_WORKSTREAM: 'WS2' });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    assert.deepEqual(readStatus('WS2').items.map((item) => item.id), ['A2']);

    const viaFlag = ws(['add', 'inbox', '--id', 'A3', '--title', 't', '--text', 'x',
      '--workstream', 'WS1']);
    assert.equal(viaFlag.status, 0, viaFlag.stderr);
    assert.deepEqual(readStatus('WS1').items.map((item) => item.id), ['A3']);

    const unknown = ws(['add', 'inbox', '--id', 'A4', '--title', 't', '--text', 'x',
      '--workstream', 'NOPE']);
    assert.equal(unknown.status, 2);
    assert.equal(unknown.stderr.trim().split('\n').length, 1);

    writeRawEvent('WS1', '20990101T000000000003Z-00000003.json', {
      id: '00000003', at: '2026-01-01T00:00:00+00:00', machine: 'm', session: null,
      type: 'workstream_closed', data: {},
    }, wt1);
    writeRawEvent('WS2', '20990101T000000000004Z-00000004.json', {
      id: '00000004', at: '2026-01-01T00:00:00+00:00', machine: 'm', session: null,
      type: 'workstream_closed', data: {},
    }, wt2);
    const closed = ws(['add', 'inbox', '--id', 'A5', '--title', 't', '--text', 'x']);
    assert.equal(closed.status, 2);
    assert.match(closed.stderr, /no open workstream/);
  });

  it('names the missing registry or the empty candidate list', () => {
    const missing = ws(['status', '--workstream', 'WS1', '--json']);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /not registered/);
    const invalid = ws(['status', '--workstream', '../escape', '--json']);
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /invalid workstream id/);
    const empty = ws(['add', 'inbox', '--id', 'A1', '--title', 't', '--text', 'x']);
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /no open workstream/);
  });
});
