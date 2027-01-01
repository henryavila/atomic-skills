import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFile, execFileSync } from 'node:child_process';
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
import { DELEGATE_PY, git, initGitRepo, runDelegate } from './helpers/delegate-runner-kit.js';

const GH_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const log = process.env.FAKE_GH_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const sub = args.slice(0, 2).join(' ');
if (sub === 'pr list') {
  if (process.env.FAKE_GH_LIST_EXIT) {
    process.stderr.write((process.env.FAKE_GH_LIST_ERR || 'gh list failed') + '\\n');
    process.exit(Number(process.env.FAKE_GH_LIST_EXIT));
  }
  process.stdout.write((process.env.FAKE_GH_LIST_JSON || '[]') + '\\n');
  process.exit(0);
}
if (sub === 'pr create') {
  if (process.env.FAKE_GH_CREATE_EXIT) {
    process.stderr.write((process.env.FAKE_GH_CREATE_ERR || 'gh create failed') + '\\n');
    process.exit(Number(process.env.FAKE_GH_CREATE_EXIT));
  }
  process.stdout.write((process.env.FAKE_GH_CREATE_URL || 'https://example.test/pr/7') + '\\n');
  process.exit(0);
}
if (sub === 'pr merge') {
  if (process.env.FAKE_GH_MERGE_EXIT) {
    process.stderr.write((process.env.FAKE_GH_MERGE_ERR || 'gh merge failed') + '\\n');
    process.exit(Number(process.env.FAKE_GH_MERGE_EXIT));
  }
  process.stdout.write('merged\\n');
  process.exit(0);
}
process.stderr.write('gh: unsupported ' + args.join(' ') + '\\n');
process.exit(1);
`;

const PR_URL = 'https://example.test/pr/7';
const PR_NUMBER = 7;
const YES_COMMAND = /workstream advance C1 --workstream \S+ --message <id> --step (opened_pr|merged|cleaned)$/;

function pullRequest(state, checks = []) {
  return {
    number: PR_NUMBER,
    state,
    url: PR_URL,
    mergeable: 'MERGEABLE',
    statusCheckRollup: checks,
  };
}

const CHECK_GREEN = { status: 'COMPLETED', conclusion: 'SUCCESS' };
const CHECK_PENDING = { status: 'IN_PROGRESS', conclusion: null };
const CHECK_FAILED = { status: 'COMPLETED', conclusion: 'FAILURE' };

const PR_CASES = [
  { ci: 'no_pr', json: [] },
  { ci: 'ci_pending', json: [pullRequest('OPEN', [CHECK_PENDING])] },
  { ci: 'ci_failed', json: [pullRequest('OPEN', [CHECK_FAILED])] },
  { ci: 'ci_green', json: [pullRequest('OPEN', [CHECK_GREEN])] },
  { ci: 'merged', json: [pullRequest('MERGED')] },
  { ci: 'closed', json: [pullRequest('CLOSED')] },
];

describe('delegate.py workstream pull request facts, next and advance', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let homes;
  let ghPath;
  let ghLog;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-pr-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    homes = new Map();
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    ghPath = join(root, 'fake-gh');
    ghLog = join(root, 'gh.log');
    writeFileSync(ghPath, GH_SCRIPT);
    chmodSync(ghPath, 0o755);
    baseEnv = {
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      DELEGATE_GH: ghPath,
      FAKE_GH_LOG: ghLog,
      FAKE_GH_LIST_JSON: undefined,
      FAKE_GH_LIST_EXIT: undefined,
      FAKE_GH_LIST_ERR: undefined,
      FAKE_GH_CREATE_EXIT: undefined,
      FAKE_GH_CREATE_ERR: undefined,
      FAKE_GH_CREATE_URL: undefined,
      FAKE_GH_MERGE_EXIT: undefined,
      FAKE_GH_MERGE_ERR: undefined,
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

  function wsFolder(id) {
    return join(homes.get(id) || repoDir, '.atomic-skills', 'workstreams', id);
  }

  function eventsDir(id) {
    return join(wsFolder(id), 'events');
  }

  function events(id) {
    const folder = eventsDir(id);
    if (!existsSync(folder)) return [];
    return readdirSync(folder).sort().map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
  }

  function localDir(id) {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id);
  }

  function writeRuns(id, lines) {
    mkdirSync(localDir(id), { recursive: true });
    writeFileSync(join(localDir(id), 'runs.jsonl'),
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  }

  function delivered(wsId, itemId) {
    writeRuns(wsId, [{
      event: 'run_ended', item: itemId, token: 't', outcome: 'reviewed',
      at: '2026-01-01T00:00:01+00:00',
    }]);
  }

  function init(id, extra = []) {
    let home = repoDir;
    if (id !== 'WS') {
      home = join(root, `ws-home-${id}`);
      git(repoDir, 'worktree', 'add', '-q', '-b', `ws-branch/${id}`, home);
    }
    homes.set(id, home);
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', home, '--integration-ref', 'main', ...extra]);
  }

  function addCard(wsId, id) {
    return ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', `feat/${id}`,
      '--worktree', join(root, `wt-${id}`), '--workstream', wsId]);
  }

  function statusJson(id, env = {}) {
    return JSON.parse(ok(['status', '--workstream', id, '--json'], env).stdout);
  }

  function nextJson(id, env = {}) {
    return JSON.parse(ok(['next', '--workstream', id, '--json'], env).stdout);
  }

  function readLog() {
    if (!existsSync(ghLog)) return [];
    return readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  function ghCalls(command) {
    return readLog().filter((args) => args.slice(0, 2).join(' ') === command);
  }

  function makeOrigin() {
    const origin = join(root, 'origin.git');
    execFileSync('git', ['init', '--bare', '-q', origin]);
    git(repoDir, 'remote', 'add', 'origin', origin);
    git(repoDir, 'push', '-q', '-u', 'origin', 'main');
    return origin;
  }

  function makeWorktree(branch, path) {
    git(repoDir, 'worktree', 'add', '-q', '-b', branch, path);
    writeFileSync(join(path, 'work.txt'), `work on ${branch}\n`);
    git(path, 'add', 'work.txt');
    git(path, 'commit', '-q', '-m', `work on ${branch}`);
  }

  function advanced(id) {
    return events(id).filter((event) => event.type === 'advanced');
  }

  it('reduces every pull request answer to one ci fact', () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');

    for (const entry of PR_CASES) {
      const status = statusJson('WS', { FAKE_GH_LIST_JSON: JSON.stringify(entry.json) });
      const item = status.items.find((value) => value.id === 'C1');
      assert.equal(item.state, 'ci', entry.ci);
      assert.equal(item.ci, entry.ci);
      assert.equal(item.url, entry.ci === 'no_pr' ? null : PR_URL);
      assert.equal(item.number, entry.ci === 'no_pr' ? undefined : PR_NUMBER);
    }
    assert.equal(ghCalls('pr list').length, PR_CASES.length);
  });

  it('counts no checks as green and reads both check shapes', () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const cases = [
      { json: [pullRequest('OPEN', [])], ci: 'ci_green' },
      { json: [pullRequest('OPEN', [{ state: 'SUCCESS' }])], ci: 'ci_green' },
      { json: [pullRequest('OPEN', [{ state: 'FAILURE' }])], ci: 'ci_failed' },
      { json: [pullRequest('OPEN', [{ state: 'PENDING' }])], ci: 'ci_pending' },
      { json: [pullRequest('OPEN', [{ status: 'COMPLETED', conclusion: 'CANCELLED' }])],
        ci: 'ci_failed' },
      { json: [pullRequest('OPEN', [{ status: 'COMPLETED', conclusion: null }])],
        ci: 'ci_pending' },
    ];
    for (const entry of cases) {
      const status = statusJson('WS', { FAKE_GH_LIST_JSON: JSON.stringify(entry.json) });
      assert.equal(status.items.find((value) => value.id === 'C1').ci, entry.ci);
    }
  });

  it('treats a missing, failing or unreadable gh as unknown and still exits 0', () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const failures = [
      { DELEGATE_GH: join(root, 'gh-not-installed') },
      { FAKE_GH_LIST_EXIT: '1', FAKE_GH_LIST_ERR: 'gh exploded' },
      { FAKE_GH_LIST_JSON: 'not json' },
      { FAKE_GH_LIST_JSON: '{"not": "a list"}' },
    ];
    for (const env of failures) {
      const status = statusJson('WS', env);
      const item = status.items.find((value) => value.id === 'C1');
      assert.equal(item.state, 'ci', JSON.stringify(env));
      assert.equal(item.ci, 'unknown', JSON.stringify(env));
    }
  });

  function checkNext(entry, auto) {
    const id = `W-${auto ? 'auto' : 'manual'}-${entry.ci}`;
    init(id, auto
      ? ['--push', 'always', '--agent-does', 'merge_on_green_ci',
        '--agent-does', 'remove_integrated_worktree']
      : []);
    addCard(id, 'C1');
    delivered(id, 'C1');
    const next = nextJson(id, { FAKE_GH_LIST_JSON: JSON.stringify(entry.json) });

    if (entry.ci === 'ci_pending') {
      assert.equal(next.action, null, id);
      assert.match(next.idle, /CI is running/);
      assert.match(next.idle, /C1/);
      return;
    }
    assert.ok(next.action, id);
    assert.equal(next.action.item, 'C1', id);
    if (entry.ci === 'no_pr') {
      if (auto) {
        assert.equal(next.action.actor, 'agent', id);
        assert.match(next.action.command, /workstream advance C1/);
      } else {
        assert.equal(next.action.actor, 'operator', id);
        assert.equal(next.action.text, 'push and open the pull request');
        assert.match(next.action.command, YES_COMMAND, id);
      }
    } else if (entry.ci === 'ci_failed') {
      assert.equal(next.action.actor, 'agent', id);
      assert.match(next.action.text, /fix the failing checks/);
      assert.match(next.action.text, new RegExp(PR_URL.replace(/[.]/g, '\\.')));
    } else if (entry.ci === 'ci_green') {
      if (auto) {
        assert.equal(next.action.actor, 'agent', id);
        assert.match(next.action.command, /workstream advance C1/);
      } else {
        assert.equal(next.action.actor, 'operator', id);
        assert.equal(next.action.text, 'merge');
        assert.match(next.action.command, YES_COMMAND, id);
      }
    } else if (entry.ci === 'merged') {
      assert.equal(next.action.actor, 'operator', id);
      assert.match(next.action.text, /merged/);
      assert.equal(next.action.command, null, id);
    } else if (entry.ci === 'closed') {
      assert.equal(next.action.actor, 'operator', id);
      assert.match(next.action.text, /closed/);
      assert.equal(next.action.command, null, id);
    }
  }

  it('gives the listed next action under both policy settings', () => {
    for (const entry of PR_CASES) {
      checkNext(entry, false);
      checkNext(entry, true);
    }
  });

  it('gives an operator action naming an unknown pull request state', () => {
    for (const auto of [false, true]) {
      const id = auto ? 'W-unknown-auto' : 'W-unknown-manual';
      init(id, auto ? ['--push', 'always', '--agent-does', 'merge_on_green_ci'] : []);
      addCard(id, 'C1');
      delivered(id, 'C1');
      const next = nextJson(id, { FAKE_GH_LIST_EXIT: '1' });
      assert.ok(next.action, id);
      assert.equal(next.action.actor, 'operator', id);
      assert.match(next.action.text, /unknown/, id);
    }
  });

  it('advance opens the pull request when the policy pushes', () => {
    const origin = makeOrigin();
    const worktree = join(root, 'wt-C1');
    makeWorktree('feat/C1', worktree);
    init('WS', ['--push', 'always']);
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const res = ok(['advance', 'C1', '--workstream', 'WS'], {
      FAKE_GH_LIST_JSON: '[]',
      FAKE_GH_CREATE_URL: 'https://example.test/pr/9',
    });
    assert.match(res.stdout, /opened_pr/);
    const found = advanced('WS');
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].data,
      { item: 'C1', step: 'opened_pr', result: 'https://example.test/pr/9' });
    const calls = ghCalls('pr create');
    assert.equal(calls.length, 1);
    const args = calls[0];
    assert.ok(args.includes('--head') && args.includes('feat/C1'));
    assert.ok(args.includes('--base') && args.includes('main'));
    assert.ok(args.includes('--title') && args.includes('card C1'));
    assert.ok(args.includes('--body') && args.includes('Workstream WS, item C1.'));
    assert.ok(git(origin, 'rev-parse', '--verify', 'refs/heads/feat/C1'));
  });

  it('advance names the integration branch as the base, with its slashes', () => {
    makeOrigin();
    makeWorktree('feat/C1', join(root, 'wt-C1'));
    git(repoDir, 'remote', 'add', 'up/stream', join(root, 'nowhere'));
    for (const [ref, base] of [['origin/main', 'main'], ['origin/release/x', 'release/x'],
      ['release/x', 'release/x'], ['up/stream/release/x', 'release/x'], ['refs/heads/rel/y', 'rel/y'],
      ['refs/remotes/origin/rel/y', 'rel/y']]) {
      const id = `WS-${ref.replaceAll('/', '-')}`;
      init(id, ['--push', 'always', '--integration-ref', ref]);
      addCard(id, 'C1');
      delivered(id, 'C1');
      ok(['advance', 'C1', '--workstream', id],
        { FAKE_GH_LIST_JSON: '[]', FAKE_GH_CREATE_URL: 'https://example.test/pr/9' });
      const args = ghCalls('pr create').at(-1);
      assert.equal(args[args.indexOf('--base') + 1], base, ref);
    }
  });

  it('advance merges a green pull request when the policy allows it', () => {
    init('WS', ['--agent-does', 'merge_on_green_ci']);
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const res = ok(['advance', 'C1', '--workstream', 'WS'], {
      FAKE_GH_LIST_JSON: JSON.stringify([pullRequest('OPEN', [CHECK_GREEN])]),
    });
    assert.match(res.stdout, /merged/);
    const found = advanced('WS');
    assert.equal(found.length, 1);
    assert.equal(found[0].data.item, 'C1');
    assert.equal(found[0].data.step, 'merged');
    const calls = ghCalls('pr merge');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['pr', 'merge', String(PR_NUMBER), '--merge']);
    assert.equal(ghCalls('pr create').length, 0);
  });

  it('advance removes an integrated worktree and its branch when the policy allows it', () => {
    const worktree = join(root, 'wt-C1');
    makeWorktree('feat/C1', worktree);
    git(repoDir, 'merge', '--no-ff', '-q', '-m', 'merge C1', 'feat/C1');
    init('WS', ['--agent-does', 'remove_integrated_worktree']);
    addCard('WS', 'C1');
    const res = ok(['advance', 'C1', '--workstream', 'WS'], { FAKE_GH_LIST_JSON: '[]' });
    assert.match(res.stdout, /cleaned/);
    const found = advanced('WS');
    assert.equal(found.length, 1);
    assert.equal(found[0].data.item, 'C1');
    assert.equal(found[0].data.step, 'cleaned');
    assert.equal(existsSync(worktree), false);
    assert.equal(git(repoDir, 'branch', '--list', 'feat/C1'), '');
    assert.deepEqual(readLog(), []);
  });

  it('advance retries a clean whose worktree is gone and whose merge is not on HEAD', () => {
    const integration = join(root, 'wt-integration');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'integration', integration, 'main');
    const worktree = join(root, 'wt-C1');
    makeWorktree('feat/C1', worktree);
    git(integration, 'merge', '--no-ff', '-q', '-m', 'merge C1', 'feat/C1');
    git(repoDir, 'worktree', 'remove', worktree);
    assert.ok(git(repoDir, 'branch', '--list', 'feat/C1'));

    init('WS', ['--integration-ref', 'integration',
      '--agent-does', 'remove_integrated_worktree']);
    addCard('WS', 'C1');
    const res = ok(['advance', 'C1', '--workstream', 'WS'], { FAKE_GH_LIST_JSON: '[]' });
    assert.match(res.stdout, /cleaned/);
    assert.equal(existsSync(worktree), false);
    assert.equal(git(repoDir, 'branch', '--list', 'feat/C1'), '');
    assert.equal(advanced('WS').length, 1, 'the retry records the event');
  });

  it('advance refuses to clean a card integrated by subject when its branch is not on the ref', () => {
    const worktree = join(root, 'wt-C1');
    makeWorktree('feat/C1', worktree);
    writeFileSync(join(repoDir, 'subject-main.txt'), 'main work\n');
    git(repoDir, 'add', 'subject-main.txt');
    git(repoDir, 'commit', '-q', '-m', 'work C1 is integrated by subject');
    init('WS', ['--agent-does', 'remove_integrated_worktree']);
    addCard('WS', 'C1');
    const before = events('WS').length;

    const res = ws(['advance', 'C1', '--workstream', 'WS'], { FAKE_GH_LIST_JSON: '[]' });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /delegate: branch feat\/C1 is not on main/);
    assert.ok(existsSync(worktree), 'the worktree is kept');
    assert.ok(git(repoDir, 'branch', '--list', 'feat/C1'), 'the branch is kept');
    assert.equal(advanced('WS').length, 0);
    assert.equal(events('WS').length, before);
  });

  it('next asks the operator or the agent to clean an integrated card under both policies', () => {
    for (const auto of [false, true]) {
      const wsId = auto ? 'WS-auto' : 'WS-manual';
      const cardId = auto ? 'C-auto' : 'C-manual';
      const branch = `feat/${cardId}`;
      const worktree = join(root, `wt-${cardId}`);
      makeWorktree(branch, worktree);
      git(repoDir, 'merge', '--no-ff', '-q', '-m', `merge ${cardId}`, branch);
      init(wsId, auto ? ['--agent-does', 'remove_integrated_worktree'] : []);
      addCard(wsId, cardId);
      const next = nextJson(wsId);
      assert.equal(next.action.item, cardId, wsId);
      assert.equal(next.action.kind, 'integrated', wsId);
      assert.match(next.action.text, new RegExp(worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      if (auto) {
        assert.equal(next.action.actor, 'agent', wsId);
        assert.match(next.action.command, new RegExp(`workstream advance ${cardId}`), wsId);
      } else {
        assert.equal(next.action.actor, 'operator', wsId);
        assert.match(next.action.command,
          new RegExp(`workstream advance ${cardId} --workstream ${wsId} --message <id> --step cleaned$`), wsId);
      }
    }
  });

  it('advance refuses a state or policy that calls for no step', () => {
    const cases = [
      {
        id: 'WS-pending',
        setup: () => {
          init('WS-pending');
          addCard('WS-pending', 'C1');
          delivered('WS-pending', 'C1');
        },
        env: { FAKE_GH_LIST_JSON: JSON.stringify([pullRequest('OPEN', [CHECK_PENDING])]) },
        forbidden: 'pr create',
      },
      {
        id: 'WS-manual',
        setup: () => {
          init('WS-manual');
          addCard('WS-manual', 'C1');
          delivered('WS-manual', 'C1');
        },
        env: { FAKE_GH_LIST_JSON: '[]' },
        forbidden: 'pr create',
      },
      {
        id: 'WS-green',
        setup: () => {
          init('WS-green');
          addCard('WS-green', 'C1');
          delivered('WS-green', 'C1');
        },
        env: { FAKE_GH_LIST_JSON: JSON.stringify([pullRequest('OPEN', [CHECK_GREEN])]) },
        forbidden: 'pr merge',
      },
      {
        id: 'WS-integrated',
        setup: () => {
          const worktree = join(root, 'wt-C1');
          makeWorktree('feat/C1', worktree);
          git(repoDir, 'merge', '--no-ff', '-q', '-m', 'merge C1', 'feat/C1');
          init('WS-integrated');
          addCard('WS-integrated', 'C1');
        },
        env: { FAKE_GH_LIST_JSON: '[]' },
        forbidden: null,
      },
    ];
    for (const entry of cases) {
      entry.setup();
      const before = events(entry.id).length;
      const res = ws(['advance', 'C1', '--workstream', entry.id], entry.env);
      assert.equal(res.status, 2, entry.id);
      assert.match(res.stderr, /action:/);
      assert.equal(advanced(entry.id).length, 0);
      assert.equal(events(entry.id).length, before);
      if (entry.forbidden) assert.equal(ghCalls(entry.forbidden).length, 0);
    }
  });

  function say(id, text) {
    return JSON.parse(ok(['say', '--text', text, '--workstream', id, '--json']).stdout).id;
  }

  const GREEN = { FAKE_GH_LIST_JSON: JSON.stringify([pullRequest('OPEN', [CHECK_GREEN])]) };

  function advanceWith(message, env = {}, id = 'WS') {
    return ws(['advance', 'C1', '--workstream', id, '--message', message], env);
  }

  function assertRefused(res, pattern, before, id = 'WS') {
    assert.equal(res.status, 2, res.stderr || res.stdout);
    assert.match(res.stderr, pattern);
    assert.equal(events(id).length, before);
  }

  it('a yes merges a green pull request once, without a policy, and is spent', () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const yes = say('WS', 'pode mesclar');
    const res = advanceWith(yes, GREEN);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /advanced C1: merged/);
    assert.deepEqual(ghCalls('pr merge'), [['pr', 'merge', String(PR_NUMBER), '--merge']]);

    const [found] = advanced('WS');
    assert.deepEqual(found.data, {
      item: 'C1',
      step: 'merged',
      result: PR_URL,
      message: { id: yes, sha256: createHash('sha256').update('pode mesclar').digest('hex') },
    });
    const status = statusJson('WS', GREEN);
    assert.deepEqual(status.untriaged_messages, []);
    assert.deepEqual(status.policy.agent_does, [], 'the policy did not change');

    const before = events('WS').length;
    assertRefused(advanceWith(yes, GREEN), /was already used/, before);
    assertRefused(advanceWith('m-00000000', GREEN), /is not in the inbox/, before);
    assert.equal(ghCalls('pr merge').length, 1);
  });

  it('a yes to the push never merges a pull request that turned green meanwhile', () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const yes = say('WS', 'pode enviar');
    const before = events('WS').length;
    const named = (step) => ws(['advance', 'C1', '--message', yes, '--step', step], GREEN);
    assertRefused(named('opened_pr'), /the yes was for opened_pr, but the state now calls for merged/, before);
    assert.equal(ghCalls('pr merge').length, 0);
    const res = named('merged');
    assert.equal(res.status, 0, res.stderr);
  });

  it('an empty message id is refused even when the policy allows the step', () => {
    init('WS', ['--agent-does', 'merge_on_green_ci']);
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    assertRefused(advanceWith('', GREEN), /is not in the inbox/, events('WS').length);
    assert.equal(ghCalls('pr merge').length, 0);
  });

  it('a yes merges nothing while the checks are not green', () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const yes = say('WS', 'yes');
    const before = events('WS').length;
    for (const entry of PR_CASES.filter((value) => !['no_pr', 'ci_green'].includes(value.ci))) {
      assertRefused(advanceWith(yes, { FAKE_GH_LIST_JSON: JSON.stringify(entry.json) }),
        /calls for no step/, before);
    }
    assertRefused(advanceWith(yes, { FAKE_GH_LIST_EXIT: '1' }), /calls for no step/, before);
    assert.equal(ghCalls('pr merge').length, 0);
    // The refusals spent nothing: the same yes still merges when the checks pass.
    assert.equal(advanceWith(yes, GREEN).status, 0);
  });

  it('a yes opens the pull request, and a failed step leaves it usable', () => {
    makeOrigin();
    makeWorktree('feat/C1', join(root, 'wt-C1'));
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const yes = say('WS', 'yes');
    const before = events('WS').length;
    const failed = advanceWith(yes, { FAKE_GH_LIST_JSON: '[]', FAKE_GH_CREATE_EXIT: '1' });
    assert.equal(failed.status, 1);
    assert.equal(events('WS').length, before);
    const res = advanceWith(yes, { FAKE_GH_LIST_JSON: '[]' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(advanced('WS')[0].data.step, 'opened_pr');
  });

  it('a yes cleans an integrated card, and a closed workstream takes none', () => {
    const worktree = join(root, 'wt-C1');
    makeWorktree('feat/C1', worktree);
    git(repoDir, 'merge', '--no-ff', '-q', '-m', 'merge C1', 'feat/C1');
    init('WS');
    addCard('WS', 'C1');
    const yes = say('WS', 'limpa');
    assert.equal(advanceWith(yes).status, 0);
    assert.equal(advanced('WS')[0].data.step, 'cleaned');
    assert.equal(existsSync(worktree), false);

    ok(['close', '--workstream', 'WS']);
    const before = events('WS').length;
    assertRefused(ws(['advance', 'C1', '--workstream', 'WS']), /is closed/, before);
    assertRefused(advanceWith(yes), /is closed/, before);
  });

  it('commits the words of the yes only when the policy stores messages', () => {
    init('WS');
    ok(['policy', 'set', '--store-messages', 'true', '--message', say('WS', 'store them'),
      '--workstream', 'WS']);
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    assert.equal(advanceWith(say('WS', 'merge it'), GREEN).status, 0);
    assert.equal(advanced('WS')[0].data.text, 'merge it');
  });

  it('two commands with the same yes merge once', async () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const yes = say('WS', 'yes');
    const args = [DELEGATE_PY, 'workstream', 'advance', 'C1', '--workstream', 'WS', '--message', yes];
    const runs = [0, 1].map(() => new Promise((resolve) => {
      execFile('python3', args, {
        cwd: repoDir, env: { ...process.env, ...baseEnv, ...GREEN, PYTHONDONTWRITEBYTECODE: '1' },
      }, (error) => resolve(error ? error.code : 0));
    }));
    assert.deepEqual((await Promise.all(runs)).sort(), [0, 2]);
    assert.equal(ghCalls('pr merge').length, 1);
    assert.equal(advanced('WS').length, 1);
  });

  it('advance exits 1 and writes no event when a step command fails', () => {
    const origin = makeOrigin();
    const worktree = join(root, 'wt-C1');
    makeWorktree('feat/C1', worktree);
    init('WS', ['--push', 'always']);
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    const before = events('WS').length;
    const res = ws(['advance', 'C1', '--workstream', 'WS'], {
      FAKE_GH_LIST_JSON: '[]',
      FAKE_GH_CREATE_EXIT: '1',
      FAKE_GH_CREATE_ERR: 'the pull request could not be opened',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /the pull request could not be opened/);
    assert.equal(advanced('WS').length, 0);
    assert.equal(events('WS').length, before);
    assert.ok(git(origin, 'rev-parse', '--verify', 'refs/heads/feat/C1'));
  });

  it('the hook reads no pull request, while status does', () => {
    init('WS');
    addCard('WS', 'C1');
    delivered('WS', 'C1');
    for (const payload of [
      { hook_event_name: 'SessionStart', cwd: repoDir, session_id: 's1' },
      { hook_event_name: 'Stop', cwd: repoDir, session_id: 's1' },
    ]) {
      const res = runDelegate(['workstream', 'hook'], baseEnv, repoDir, JSON.stringify(payload));
      assert.equal(res.status, 0, res.stderr);
    }
    assert.deepEqual(readLog(), []);
    statusJson('WS', { FAKE_GH_LIST_JSON: '[]' });
    assert.equal(ghCalls('pr list').length, 1);
  });
});
