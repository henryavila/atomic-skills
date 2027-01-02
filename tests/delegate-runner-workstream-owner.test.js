// The owner's commands over an existing workstream: `policy set`, `edit`,
// `overview` and `init --create-home`.
import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import {
  chmodSync,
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
import { tmpdir } from 'node:os';
import { git, initGitRepo, runDelegate } from './helpers/delegate-runner-kit.js';

// What init records of the plan review and of the project's quality gate.
const CHECKS = { plan_review: 'off', quality_gate: { state: 'absent', command: null } };

describe('delegate.py workstream owner commands', () => {
  let root;
  let atomicHome;
  let repoDir;
  let ghLog;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-owner-')));
    atomicHome = join(root, 'atomic-home');
    const emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    for (const dir of [atomicHome, emptyHome, repoDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    const ghStub = join(root, 'gh-stub');
    ghLog = join(root, 'gh.log');
    writeFileSync(ghStub, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FAKE_GH_LOG"\nexit 1\n');
    chmodSync(ghStub, 0o755);
    baseEnv = {
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      ATOMIC_SKILLS_WORKSTREAM: undefined,
      ATOMIC_SKILLS_SESSION: undefined,
      DELEGATE_GH: ghStub,
      FAKE_GH_LOG: ghLog,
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

  function ws(args, { env = {}, cwd = repoDir } = {}) {
    return runDelegate(['workstream', ...args], { ...baseEnv, ...env }, cwd);
  }

  function ok(args, options) {
    const res = ws(args, options);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }

  function init(id = 'WS', home = repoDir) {
    ok(['init', id, '--goal', `goal ${id}`, '--done-when', 'done', '--plan-review', 'off', '--home', home,
      '--integration-ref', 'main']);
  }

  function events(id = 'WS', home = repoDir) {
    const dir = join(home, '.atomic-skills', 'workstreams', id, 'events');
    return readdirSync(dir).sort().map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')));
  }

  const say = (text, options) => JSON.parse(ok(['say', '--text', text, '--json'], options).stdout).id;
  const status = (options) => JSON.parse(ok(['status', '--json'], options).stdout);
  const addDecision = (id, options) => ok(['add', 'decision', '--id', id, '--title', `question ${id}`,
    '--option', 'a', '--option', 'b', '--recommendation', 'a'], options);

  function refused(args, pattern) {
    const before = events().length;
    const res = ws(args);
    assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr || res.stdout}`);
    assert.match(res.stderr, pattern);
    assert.equal(events().length, before, args.join(' '));
  }

  describe('policy set', () => {
    it('changes only the named keys, records the consent and shows in status', () => {
      init();
      assert.deepEqual(status().policy,
        { max_parallel: 2, push: 'manual', store_messages: false, agent_does: [], ...CHECKS });
      const yes = say('yes, merge on green');
      ok(['policy', 'set', '--agent-does', 'merge_on_green_ci', '--push', 'always', '--message', yes]);
      assert.deepEqual(status().policy, {
        max_parallel: 2, push: 'always', store_messages: false, agent_does: ['merge_on_green_ci'],
        ...CHECKS,
      });
      const changed = events().find((event) => event.type === 'policy_changed').data;
      assert.deepEqual(changed, {
        policy: { push: 'always', agent_does: ['merge_on_green_ci'] },
        message: { id: yes, sha256: createHash('sha256').update('yes, merge on green').digest('hex') },
      });
      assert.equal(git(repoDir, 'status', '--porcelain'), '');

      ok(['policy', 'set', '--no-agent-does', '--max-parallel', '4', '--message', say('undo')]);
      assert.deepEqual(status().policy,
        { max_parallel: 4, push: 'always', store_messages: false, agent_does: [], ...CHECKS });
    });

    it('store-messages takes effect after the change, not on the message that asked for it', () => {
      init();
      ok(['policy', 'set', '--store-messages', 'true', '--message', say('keep my words')]);
      assert.equal('text' in events().find((event) => event.type === 'policy_changed').data, false);
      addDecision('D1');
      ok(['decide', 'D1', '--answer', 'a', '--message', say('go with a')]);
      assert.equal(events().find((event) => event.type === 'decided').data.text, 'go with a');
      ok(['policy', 'set', '--store-messages', 'false', '--message', say('stop keeping them')]);
      assert.equal(status().policy.store_messages, false);
    });

    it('refuses no change, a bad value, a contradiction and a missing or used message', () => {
      init();
      const yes = say('yes');
      refused(['policy', 'set', '--message', yes], /nothing to change/);
      refused(['policy', 'set', '--push', 'manual', '--message', yes], /nothing to change/);
      refused(['policy', 'set', '--max-parallel', '0', '--message', yes], /at least 1/);
      refused(['policy', 'set', '--push', 'always'], /--message/);
      refused(['policy', 'set', '--push', 'always', '--message', 'm-nope'], /not in the inbox/);
      refused(['policy', 'set', '--agent-does', 'merge_on_green_ci', '--no-agent-does', '--message', yes],
        /not allowed with/);
      ok(['policy', 'set', '--push', 'always', '--message', yes]);
      refused(['policy', 'set', '--push', 'manual', '--message', yes], /was already used/);
    });
  });

  describe('edit', () => {
    it('changes an open decision everywhere it is shown and keeps the other fields', () => {
      init();
      addDecision('D1');
      ok(['edit', 'D1', '--title', 'sharper question', '--option', 'x', '--option', 'y', '--option', 'z',
        '--recommendation', 'y']);
      const item = status().items[0];
      assert.equal(item.title, 'sharper question');
      assert.deepEqual(item.options, ['x', 'y', 'z']);
      assert.equal(item.recommendation, 'y');
      assert.equal(item.state, 'open');
      const [asked] = JSON.parse(ok(['next', '--json']).stdout).operator;
      assert.deepEqual([asked.title, asked.options, asked.recommendation],
        ['sharper question', ['x', 'y', 'z'], 'y']);
      const panel = readFileSync(join(repoDir, '.atomic-skills/workstreams/WS/STATUS.md'), 'utf8');
      assert.match(panel, /sharper question/);
      assert.doesNotMatch(panel, /question D1/);

      ok(['edit', 'D1', '--title', 'third wording']);
      assert.deepEqual(status().items[0].options, ['x', 'y', 'z']);
    });

    it('a message said before the question changed cannot answer it', () => {
      init();
      addDecision('D1');
      const early = say('a');
      ok(['edit', 'D1', '--option', 'c', '--option', 'd', '--recommendation', 'c']);
      refused(['decide', 'D1', '--answer', 'a', '--message', early], /before decision "D1" was changed/);
      ok(['decide', 'D1', '--answer', 'c', '--message', say('c')]);
      assert.equal(status().items[0].state, 'answered');
    });

    it('refuses other types, answered or dropped decisions, one option, and no change', () => {
      init();
      addDecision('D1');
      addDecision('D2');
      ok(['add', 'operator_task', '--id', 'T1', '--title', 't']);
      refused(['edit', 'T1', '--title', 'x'], /not a decision/);
      refused(['edit', 'NOPE', '--title', 'x'], /names no item/);
      refused(['edit', 'D1'], /nothing to change/);
      refused(['edit', 'D1', '--title', 'question D1'], /nothing to change/);
      refused(['edit', 'D1', '--title', '  '], /must not be empty/);
      refused(['edit', 'D1', '--option', 'only'], /at least 2/);
      ok(['decide', 'D1', '--answer', 'a', '--message', say('a')]);
      refused(['edit', 'D1', '--title', 'x'], /already answered/);
      ok(['drop', 'D2', '--reason', 'gone']);
      refused(['edit', 'D2', '--title', 'x'], /already closed/);
    });
  });

  describe('overview', () => {
    it('counts what waits for the operator in every open workstream, without gh or writes', () => {
      init('WS1');
      const wt2 = join(root, 'wt2');
      const wt3 = join(root, 'wt3');
      git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/two', wt2);
      git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/three', wt3);
      init('WS2', wt2);
      init('WS3', wt3);
      ok(['close', '--workstream', 'WS3']);
      addDecision('D1');
      addDecision('D2');
      ok(['decide', 'D2', '--answer', 'a', '--message', say('a')]);
      ok(['add', 'operator_task', '--id', 'T1', '--title', 'call']);
      ok(['add', 'inbox', '--id', 'I1', '--title', 'tip', '--text', 'secret text']);
      say('untriaged words');
      const head = git(repoDir, 'rev-parse', 'HEAD');

      const res = ok(['overview', '--json']);
      const value = JSON.parse(res.stdout);
      assert.deepEqual(value.workstreams.map((row) => row.id), ['WS1', 'WS2']);
      const [one, two] = value.workstreams;
      assert.equal(one.readable, true);
      assert.equal(one.bound, true);
      assert.deepEqual(one.operator, {
        decisions: 1, operator_tasks: 1, inbox_items: 1, untriaged_messages: 1, approve_route: false,
      });
      assert.equal(one.batch, null);
      assert.deepEqual(two.operator, {
        decisions: 0, operator_tasks: 0, inbox_items: 0, untriaged_messages: 0, approve_route: false,
      });
      assert.doesNotMatch(res.stdout, /secret text|untriaged words/);

      const text = ok(['overview']).stdout.trim().split('\n');
      assert.equal(text.length, 2);
      assert.match(text[0], /^WS1 .*decisions=1 operator_tasks=1 inbox_items=1 untriaged_messages=1/);
      assert.equal(existsSync(ghLog), false, 'overview never calls gh');
      assert.equal(git(repoDir, 'rev-parse', 'HEAD'), head);
      assert.equal(git(repoDir, 'status', '--porcelain'), '');
    });

    it('says when a card waits for the route approval, and when a home cannot be read', () => {
      init('WS1');
      const card = join(root, 'card.md');
      writeFileSync(card, '# c\n');
      ok(['add', 'card', '--id', 'C1', '--title', 'c', '--role', 'implement', '--route', 'flash',
        '--review-route', 'codex-review', '--gate', 'true', '--branch', 'feat/c1',
        '--worktree', join(root, 'wt-c1'), '--card', card, '--review-card', card]);
      say('a message that comes first in next');
      const wt2 = join(root, 'wt2');
      git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/two', wt2);
      init('WS2', wt2);
      git(repoDir, 'worktree', 'remove', '--force', wt2);
      const [one, two] = JSON.parse(ok(['overview', '--json']).stdout).workstreams;
      assert.equal(one.operator.approve_route, true);
      assert.equal(two.id, 'WS2');
      assert.equal(two.readable, false);
      assert.equal(two.operator, null);
      assert.match(ok(['overview']).stdout, /^WS2 unreadable /m);
    });

    it('is empty with no workstream and refuses outside git', () => {
      assert.deepEqual(JSON.parse(ok(['overview', '--json']).stdout), { workstreams: [] });
      assert.equal(ok(['overview']).stdout, '');
      assert.equal(ws(['overview'], { cwd: root }).status, 2);
    });
  });

  describe('init --create-home', () => {
    const args = (id, extra = []) => ['init', id, '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--integration-ref', 'main', '--create-home', ...extra];

    it('cuts the home worktree beside the repository, from the integration ref', () => {
      git(repoDir, 'checkout', '-q', '-b', 'elsewhere');
      git(repoDir, 'commit', '-q', '--allow-empty', '-m', 'not integrated');
      const home = join(root, 'repo-delegate', 'WS');
      const res = ok(args('WS'));
      assert.ok(res.stdout.includes(home), res.stdout);
      assert.equal(git(home, 'rev-parse', '--abbrev-ref', 'HEAD'), 'workstream/WS');
      assert.equal(git(home, 'merge-base', 'HEAD', 'main'), git(repoDir, 'rev-parse', 'main'));
      assert.doesNotMatch(git(home, 'log', '--format=%s'), /not integrated/);
      assert.equal(status({ cwd: home }).id, 'WS');
      assert.equal(git(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'elsewhere');
      assert.equal(git(repoDir, 'status', '--porcelain'), '');
    });

    it('from a linked worktree it still goes beside the primary tree, on the named branch', () => {
      const linked = join(root, 'linked');
      git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/linked', linked);
      ok(args('WS', ['--home-branch', 'orq/ws']), { cwd: linked });
      const home = join(root, 'repo-delegate', 'WS');
      assert.equal(git(home, 'rev-parse', '--abbrev-ref', 'HEAD'), 'orq/ws');
    });

    it('refuses before creating anything', () => {
      const home = join(root, 'repo-delegate', 'WS');
      const fails = (list, pattern) => {
        const res = ws(list);
        assert.equal(res.status, 2, res.stderr || res.stdout);
        assert.match(res.stderr, pattern);
      };
      fails(args('WS', ['--home', repoDir]), /--create-home/);
      fails(['init', 'WS', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off', '--home-branch', 'x'], /--home-branch needs --create-home/);
      fails(args('WS', ['--integration-ref', 'origin/nope']), /integration ref/);
      fails(args('WS', ['--home-branch', 'main']), /already exists/);
      fails(args('WS', ['--home-branch', 'bad..name']), /invalid branch/);
      fails(args('WS', ['--max-parallel', '0']), /at least 1/);
      assert.equal(existsSync(home), false);
      mkdirSync(home, { recursive: true });
      fails(args('WS'), /already exists/);
      assert.equal(git(repoDir, 'branch', '--list', 'workstream/WS'), '');
      init('WS2');
      fails(args('WS2'), /already exists/);
      assert.equal(existsSync(join(root, 'repo-delegate', 'WS2')), false);
    });

    it('leaves no worktree and no branch when the workstream or its branch is already taken', () => {
      const refusedClean = (id, extra, branch, pattern) => {
        const res = ws(args(id, extra));
        assert.equal(res.status, 2, res.stderr || res.stdout);
        assert.match(res.stderr, pattern);
        assert.equal(existsSync(join(root, 'repo-delegate', id)), false);
        assert.equal(git(repoDir, 'branch', '--list', branch), '');
      };
      // The integration ref already holds the folder of a workstream with this id.
      const events = join(repoDir, '.atomic-skills', 'workstreams', 'WS', 'events');
      mkdirSync(events, { recursive: true });
      writeFileSync(join(events, 'old.json'), '{}');
      git(repoDir, 'add', '-A');
      git(repoDir, 'commit', '-q', '-m', 'old workstream');
      refusedClean('WS', [], 'workstream/WS', /workstream "WS" already exists/);

      // The branch and the home of another workstream stay taken after git forgets them.
      ok(args('WS2', ['--home-branch', 'orq/two']));
      const home = join(root, 'repo-delegate', 'WS2');
      git(repoDir, 'worktree', 'remove', '--force', home);
      git(repoDir, 'branch', '-D', 'orq/two');
      refusedClean('WS3', ['--home-branch', 'orq/two'], 'orq/two', /branch "orq\/two" is already registered/);
    });
  });
});
