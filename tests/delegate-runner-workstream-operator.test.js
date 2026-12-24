import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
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
import {
  git,
  initGitRepo,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

describe('delegate.py workstream fixed binding, list and inbox', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let ghStub;
  let ghLog;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-op-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    ghStub = join(root, 'gh-stub');
    ghLog = join(root, 'gh.log');
    writeFileSync(ghStub, [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
      'exit 1',
      '',
    ].join('\n'));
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

  function ws(args, env = {}, cwd = repoDir) {
    return runDelegate(['workstream', ...args], { ...baseEnv, ...env }, cwd);
  }

  function ok(args, env = {}, cwd = repoDir) {
    const res = ws(args, env, cwd);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }

  function makeWorktree(name, branch) {
    const dir = join(root, name);
    git(repoDir, 'worktree', 'add', '-q', '-b', branch, dir);
    return dir;
  }

  function initWs(id, home, extra = []) {
    return ok(['init', id, '--goal', `goal ${id}`, '--done-when', `done ${id}`,
      '--home', home, '--integration-ref', 'main', ...extra], {}, home);
  }

  function registryFile(id) {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id, 'home.json');
  }

  function localDir(id) {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id);
  }

  function writeInbox(id, messages) {
    mkdirSync(localDir(id), { recursive: true });
    writeFileSync(join(localDir(id), 'inbox.jsonl'),
      `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`);
  }

  function eventCount(home, id) {
    const dir = join(home, '.atomic-skills', 'workstreams', id, 'events');
    return existsSync(dir) ? readdirSync(dir).length : 0;
  }

  it('refuses list and inbox outside a git repository with exit 2', () => {
    for (const args of [['list'], ['list', '--json'], ['inbox'], ['inbox', '--json']]) {
      const res = ws(args, {}, emptyHome);
      assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr}`);
      assert.ok(res.stderr.trim().length > 0);
      assert.equal(res.stdout, '');
    }
  });

  it('init records home and branch, refuses detached HEAD, unreadable branch, and duplicate home/branch', () => {
    const wt1 = makeWorktree('wt1', 'feat/one');
    initWs('WS1', wt1);
    const reg = JSON.parse(readFileSync(registryFile('WS1'), 'utf8'));
    assert.equal(reg.home, wt1);
    assert.equal(reg.branch, 'feat/one');
    assert.ok(reg.created);

    // Detached HEAD refusal before writing registry.
    const wtDetached = join(root, 'wt-detached');
    git(repoDir, 'worktree', 'add', '--detach', '-q', wtDetached);
    const detachedRes = ws(['init', 'WS-DET', '--goal', 'g', '--done-when', 'd',
      '--home', wtDetached], {}, wtDetached);
    assert.equal(detachedRes.status, 2, detachedRes.stderr);
    assert.equal(existsSync(registryFile('WS-DET')), false);
    assert.equal(eventCount(wtDetached, 'WS-DET'), 0);

    // Unborn branch refusal in an empty repo with no commits.
    const unbornRepo = join(root, 'unborn');
    mkdirSync(unbornRepo, { recursive: true });
    git(unbornRepo, 'init', '-q', '-b', 'main');
    const unbornRes = ws(['init', 'WS-UNBORN', '--goal', 'g', '--done-when', 'd',
      '--home', unbornRepo], {}, unbornRepo);
    assert.equal(unbornRes.status, 2, unbornRes.stderr);

    // Duplicate resolved home refused (even via relative path).
    const dupHome = ws(['init', 'WS-DUP-HOME', '--goal', 'g', '--done-when', 'd',
      '--home', '.'], {}, wt1);
    assert.equal(dupHome.status, 2, dupHome.stderr);
    assert.equal(existsSync(registryFile('WS-DUP-HOME')), false);

    // Closed workstream still blocks duplicate home and duplicate branch.
    ok(['close', '--workstream', 'WS1'], {}, repoDir);
    const dupClosedHome = ws(['init', 'WS-DUP-CLOSED', '--goal', 'g', '--done-when', 'd',
      '--home', wt1], {}, wt1);
    assert.equal(dupClosedHome.status, 2, dupClosedHome.stderr);

    git(repoDir, 'worktree', 'remove', wt1);
    const wtReusedBranch = join(root, 'wt-reused');
    git(repoDir, 'worktree', 'add', '-q', wtReusedBranch, 'feat/one');
    const dupBranch = ws(['init', 'WS-DUP-BRANCH', '--goal', 'g', '--done-when', 'd',
      '--home', wtReusedBranch], {}, wtReusedBranch);
    assert.equal(dupBranch.status, 2, dupBranch.stderr);
    assert.equal(existsSync(registryFile('WS-DUP-BRANCH')), false);

    // Legacy home.json without branch remains readable and still refuses duplicate home.
    const wtLegacy = makeWorktree('wt-legacy', 'feat/legacy');
    mkdirSync(join(atomicHome, 'delegate', 'workstreams', 'repo', 'WS-LEG'), { recursive: true });
    writeFileSync(registryFile('WS-LEG'), JSON.stringify({
      home: wtLegacy,
      created: '2026-01-01T00:00:00+00:00',
    }));
    const dupLegacy = ws(['init', 'WS-DUP-LEG', '--goal', 'g', '--done-when', 'd',
      '--home', wtLegacy], {}, wtLegacy);
    assert.equal(dupLegacy.status, 2, dupLegacy.stderr);

    // Multiple open workstreams with distinct home and branch are allowed.
    const wt2 = makeWorktree('wt2', 'feat/two');
    const wt3 = makeWorktree('wt3', 'feat/three');
    initWs('WS2', wt2);
    initWs('WS3', wt3);
    const listed = JSON.parse(ok(['list', '--json']).stdout);
    const legacyRow = listed.workstreams.find((entry) => entry.id === 'WS-LEG');
    assert.equal(legacyRow.branch, null);
    assert.ok(listed.workstreams.some((entry) => entry.id === 'WS2' && entry.open));
    assert.ok(listed.workstreams.some((entry) => entry.id === 'WS3' && entry.open));
  });

  it('resolves workstreams in the fixed read-only order without writing registry or session binding', () => {
    const wt1 = makeWorktree('wt1', 'feat/one');
    const wt2 = makeWorktree('wt2', 'feat/two');
    initWs('WS1', wt1);
    initWs('WS2', wt2);
    // Add an identifying item to each workstream.
    ok(['add', 'operator_task', '--id', 'T1', '--title', 'one', '--workstream', 'WS1']);
    ok(['add', 'operator_task', '--id', 'T2', '--title', 'two', '--workstream', 'WS2']);

    // Mutate session binding to WS2 and set ATOMIC_SKILLS_SESSION; resolver ignores it.
    ok(['bind', 'WS2', '--session', 'sess-ignored']);
    const regBefore1 = readFileSync(registryFile('WS1'), 'utf8');
    const regBefore2 = readFileSync(registryFile('WS2'), 'utf8');
    const sessionsDir = join(atomicHome, 'delegate', 'workstreams', 'sessions');
    const sessBefore = readFileSync(join(sessionsDir, 'sess-ignored.json'), 'utf8');

    // Step 1: explicit --workstream overrides env, worktree, and branch.
    const step1 = JSON.parse(ok(['status', '--workstream', 'WS2', '--json'],
      { ATOMIC_SKILLS_WORKSTREAM: 'WS1', ATOMIC_SKILLS_SESSION: 'sess-ignored' }, wt1).stdout);
    assert.equal(step1.id, 'WS2');

    // Step 2: ATOMIC_SKILLS_WORKSTREAM overrides worktree and branch.
    const step2 = JSON.parse(ok(['status', '--json'],
      { ATOMIC_SKILLS_WORKSTREAM: 'WS2', ATOMIC_SKILLS_SESSION: 'sess-ignored' }, wt1).stdout);
    assert.equal(step2.id, 'WS2');

    // Step 3: current worktree top-level = registered home (even from a subdir, and beats branch).
    const sub1 = join(wt1, 'sub', 'nested');
    mkdirSync(sub1, { recursive: true });
    git(wt1, 'checkout', '-q', '-b', 'feat/temp');
    const step3 = JSON.parse(ok(['status', '--json'],
      { ATOMIC_SKILLS_SESSION: 'sess-ignored' }, sub1).stdout);
    assert.equal(step3.id, 'WS1');

    // Step 4: current branch = registered branch (from another worktree).
    git(wt1, 'checkout', '-q', '-b', 'feat/temp2');
    const wtOther = join(root, 'wt-other');
    git(repoDir, 'worktree', 'add', '-q', wtOther, 'feat/one');
    const step4 = JSON.parse(ok(['status', '--json'],
      { ATOMIC_SKILLS_SESSION: 'sess-ignored' }, wtOther).stdout);
    assert.equal(step4.id, 'WS1');

    // Step 5 (several open, no match): exit 2 listing open ids.
    const ambiguous = ws(['status', '--json'], { ATOMIC_SKILLS_SESSION: 'sess-ignored' }, repoDir);
    assert.equal(ambiguous.status, 2);
    assert.match(ambiguous.stderr, /several workstreams are open: WS1, WS2; pass --workstream/);

    // Steps 3 and 4 match closed workstreams too.
    ok(['done', 'T1', '--note', 'done', '--workstream', 'WS1']);
    ok(['close', '--workstream', 'WS1']);
    const closedByHome = JSON.parse(ok(['status', '--json'], {}, sub1).stdout);
    assert.equal(closedByHome.id, 'WS1');
    const closedByBranch = JSON.parse(ok(['status', '--json'], {}, wtOther).stdout);
    assert.equal(closedByBranch.id, 'WS1');

    // Step 5 (single open workstream): matches WS2 from repoDir.
    const singleOpen = JSON.parse(ok(['status', '--json'],
      { ATOMIC_SKILLS_SESSION: 'sess-ignored' }, repoDir).stdout);
    assert.equal(singleOpen.id, 'WS2');

    // Step 5 (no open workstream): exit 2.
    ok(['done', 'T2', '--note', 'done', '--workstream', 'WS2']);
    ok(['close', '--workstream', 'WS2']);
    const noneOpen = ws(['status', '--json'], {}, repoDir);
    assert.equal(noneOpen.status, 2);
    assert.match(noneOpen.stderr, /no open workstream for this repository; run workstream init/);

    // Unknown/invalid explicit or env ids exit 2.
    assert.equal(ws(['status', '--workstream', 'NOPE', '--json']).status, 2);
    assert.equal(ws(['status', '--json'], { ATOMIC_SKILLS_WORKSTREAM: 'NOPE' }).status, 2);

    // Registry and session binding were never modified by resolution.
    assert.equal(readFileSync(registryFile('WS1'), 'utf8'), regBefore1);
    assert.equal(readFileSync(registryFile('WS2'), 'utf8'), regBefore2);
    assert.equal(readFileSync(join(sessionsDir, 'sess-ignored.json'), 'utf8'), sessBefore);
  });

  it('list handles missing registry, skips corrupt entries, sorts alphabetically, computes bound and batch locally without gh', () => {
    // Missing registry directory -> empty output, exit 0.
    const emptyText = ok(['list']);
    assert.equal(emptyText.stdout, '');
    assert.deepEqual(JSON.parse(ok(['list', '--json']).stdout), { workstreams: [] });

    const wtZ = makeWorktree('wt-z', 'feat/z');
    const wtA = makeWorktree('wt-a', 'feat/a');
    const wtM = makeWorktree('wt-m', 'feat/m');
    initWs('WS-Z', wtZ);
    initWs('WS-A', wtA);
    initWs('WS-M', wtM);

    // Open a batch on WS-A with a package branch and add a delivered card; gh must NOT be called.
    ok(['batch', 'open', '1', '--state', '/tmp/s.md', '--package-branch', 'pkg/a',
      '--weekly-pct', '10', '--workstream', 'WS-A']);
    ok(['add', 'card', '--id', 'C1', '--title', 'c1', '--role', 'implement',
      '--route', 'flash', '--review-route', 'codex-review', '--gate', 'true',
      '--branch', 'feat/c1', '--worktree', join(root, 'wt-c1'), '--workstream', 'WS-A']);
    mkdirSync(localDir('WS-A'), { recursive: true });
    writeFileSync(join(localDir('WS-A'), 'runs.jsonl'), `${JSON.stringify({
      event: 'run_ended', item: 'C1', token: 't1', outcome: 'reviewed',
      at: '2026-01-01T00:00:01+00:00',
    })}\n`);

    // Close WS-Z.
    ok(['close', '--workstream', 'WS-Z']);

    // Add corrupt and missing home.json entries; list must skip them.
    const regRoot = join(atomicHome, 'delegate', 'workstreams', 'repo');
    mkdirSync(join(regRoot, 'WS-MISSING'), { recursive: true });
    mkdirSync(join(regRoot, 'WS-CORRUPT'), { recursive: true });
    writeFileSync(join(regRoot, 'WS-CORRUPT', 'home.json'), '{not json');

    // Bind session to WS-M and set ATOMIC_SKILLS_WORKSTREAM=WS-M; neither affects list.bound.
    ok(['bind', 'WS-M', '--session', 'sess-1']);
    const headBefore = git(wtA, 'rev-parse', 'HEAD');
    const headMBefore = git(wtM, 'rev-parse', 'HEAD');
    const headZBefore = git(wtZ, 'rev-parse', 'HEAD');
    const eventsBefore = {
      'WS-A': eventCount(wtA, 'WS-A'),
      'WS-M': eventCount(wtM, 'WS-M'),
      'WS-Z': eventCount(wtZ, 'WS-Z'),
    };
    const statusBefore = {
      wtA: git(wtA, 'status', '--porcelain'),
      wtM: git(wtM, 'status', '--porcelain'),
      wtZ: git(wtZ, 'status', '--porcelain'),
    };
    assert.deepEqual(statusBefore, { wtA: '', wtM: '', wtZ: '' });

    const jsonRes = ok(['list', '--json'],
      { ATOMIC_SKILLS_WORKSTREAM: 'WS-M', ATOMIC_SKILLS_SESSION: 'sess-1' }, wtA);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.deepEqual(parsed.workstreams.map((entry) => entry.id), ['WS-A', 'WS-M', 'WS-Z']);

    const byId = Object.fromEntries(parsed.workstreams.map((entry) => [entry.id, entry]));
    assert.deepEqual(Object.keys(byId['WS-A']).sort(),
      ['batch', 'bound', 'branch', 'done_when', 'goal', 'home', 'id', 'open']);
    assert.equal(byId['WS-A'].open, true);
    assert.equal(byId['WS-A'].home, wtA);
    assert.equal(byId['WS-A'].branch, 'feat/a');
    assert.equal(byId['WS-A'].goal, 'goal WS-A');
    assert.equal(byId['WS-A'].done_when, 'done WS-A');
    assert.equal(byId['WS-A'].bound, true);
    assert.deepEqual(Object.keys(byId['WS-A'].batch).sort(), ['can_close', 'id', 'open']);
    assert.deepEqual(byId['WS-A'].batch, { id: '1', open: true, can_close: false });

    assert.equal(byId['WS-M'].open, true);
    assert.equal(byId['WS-M'].bound, false);
    assert.equal(byId['WS-M'].batch, null);

    assert.equal(byId['WS-Z'].open, false);
    assert.equal(byId['WS-Z'].bound, false);
    assert.equal(byId['WS-Z'].batch, null);

    // Check bound by branch from another worktree on feat/z (closed workstream).
    git(wtM, 'checkout', '-q', '-b', 'feat/other');
    git(wtZ, 'checkout', '-q', '-b', 'feat/z-moved');
    const wtBranchZ = join(root, 'wt-branch-z');
    git(repoDir, 'worktree', 'add', '-q', wtBranchZ, 'feat/z');
    const branchList = JSON.parse(ok(['list', '--json'], {}, wtBranchZ).stdout);
    const branchMap = Object.fromEntries(branchList.workstreams.map((entry) => [entry.id, entry]));
    assert.equal(branchMap['WS-Z'].bound, true);
    assert.equal(branchMap['WS-A'].bound, false);
    assert.equal(branchMap['WS-M'].bound, false);

    // Check text output format.
    const text = ok(['list'], {}, wtA).stdout.trim().split('\n');
    assert.deepEqual(text, [
      'WS-A open bound branch=feat/a goal WS-A [batch 1 open can_close=false]',
      'WS-M open unbound branch=feat/m goal WS-M',
      'WS-Z closed unbound branch=feat/z goal WS-Z',
    ]);

    assert.equal(existsSync(ghLog), false, 'list never called gh');
    assert.equal(eventCount(wtA, 'WS-A'), eventsBefore['WS-A']);
    assert.equal(eventCount(wtM, 'WS-M'), eventsBefore['WS-M']);
    assert.equal(eventCount(wtZ, 'WS-Z'), eventsBefore['WS-Z']);
    assert.equal(git(wtA, 'status', '--porcelain'), statusBefore.wtA);
    assert.equal(git(wtM, 'status', '--porcelain'), statusBefore.wtM);
    assert.equal(git(wtZ, 'status', '--porcelain'), statusBefore.wtZ);
    assert.equal(git(wtBranchZ, 'status', '--porcelain'), '');
    assert.equal(git(wtA, 'rev-parse', 'HEAD'), headBefore);
    assert.equal(git(wtM, 'rev-parse', 'HEAD'), headMBefore);
    assert.equal(git(wtZ, 'rev-parse', 'HEAD'), headZBefore);
    assert.equal(git(wtBranchZ, 'rev-parse', 'HEAD'), headZBefore);
  });

  it('inbox filters untriaged vs --all, preserves order, omits absent source, escapes CR/LF, and never writes or calls gh', () => {
    const wt1 = makeWorktree('wt1', 'feat/one');
    initWs('WS1', wt1);

    writeInbox('WS1', [
      { id: 'm-legacy', at: '2026-01-01T00:00:00+00:00', session: 's1', text: 'legacy\nline' },
      { id: 'm-triaged', at: '2026-01-01T00:01:00+00:00', session: 's1', source: 'hook',
        text: 'already triaged' },
      { id: 'm-open', at: '2026-01-01T00:02:00+00:00', session: 's2', source: 'cli',
        text: 'line1\r\nline2\rline3' },
    ]);
    ok(['add', 'inbox', '--id', 'IN-TRIAGED', '--title', 'first item', '--text', 'body 1']);
    ok(['add', 'inbox', '--id', 'IN-DROPPED', '--title', 'second item', '--text', 'body 2']);
    ok(['add', 'inbox', '--id', 'IN-OPEN', '--title', 'third item',
      '--text', 'item line1\nitem line2']);
    ok(['triage', 'm-triaged', 'IN-TRIAGED', '--no-demand']);
    ok(['drop', 'IN-DROPPED', '--reason', 'not needed']);

    const headBefore = git(wt1, 'rev-parse', 'HEAD');
    const eventsBefore = eventCount(wt1, 'WS1');

    // Default inbox: only untriaged messages and untriaged inbox items.
    const def = JSON.parse(ok(['inbox', '--json'], {}, wt1).stdout);
    assert.equal(def.workstream, 'WS1');
    assert.deepEqual(def.messages.map((m) => m.id), ['m-legacy', 'm-open']);
    assert.equal(Object.hasOwn(def.messages[0], 'source'), false);
    assert.equal(def.messages[0].text, 'legacy\nline');
    assert.equal(def.messages[0].triaged, false);
    assert.equal(def.messages[1].source, 'cli');
    assert.equal(def.messages[1].text, 'line1\r\nline2\rline3');
    assert.equal(def.messages[1].triaged, false);

    assert.deepEqual(def.items, [{
      id: 'IN-OPEN',
      type: 'inbox',
      title: 'third item',
      text: 'item line1\nitem line2',
      state: 'untriaged',
    }]);

    // --all includes triaged messages and triaged/dropped items in file/creation order.
    const all = JSON.parse(ok(['inbox', '--json', '--all'], {}, wt1).stdout);
    assert.deepEqual(all.messages.map((m) => m.id), ['m-legacy', 'm-triaged', 'm-open']);
    assert.equal(all.messages[1].source, 'hook');
    assert.equal(all.messages[1].triaged, true);
    assert.deepEqual(all.items.map((item) => [item.id, item.state]), [
      ['IN-TRIAGED', 'triaged'],
      ['IN-DROPPED', 'dropped'],
      ['IN-OPEN', 'untriaged'],
    ]);

    // Text output keeps each record on one line with CR/LF escaped as literal \n.
    const text = ok(['inbox'], {}, wt1).stdout.trim().split('\n');
    assert.equal(text.length, 3);
    assert.match(text[0], /m-legacy/);
    assert.match(text[0], /2026-01-01T00:00:00\+00:00/);
    assert.match(text[0], /s1/);
    assert.ok(text[0].includes('legacy\\nline'), text[0]);
    assert.match(text[1], /m-open/);
    assert.ok(text[1].includes('line1\\nline2\\nline3'), text[1]);
    assert.match(text[2], /IN-OPEN/);
    assert.match(text[2], /untriaged/);
    assert.match(text[2], /third item/);
    assert.ok(text[2].includes('item line1\\nitem line2'), text[2]);

    // Unknown workstream or unresolvable workstream exits 2.
    assert.equal(ws(['inbox', '--workstream', 'NOPE']).status, 2);
    const wt2 = makeWorktree('wt2', 'feat/two');
    initWs('WS2', wt2);
    assert.equal(ws(['inbox'], {}, repoDir).status, 2);

    assert.equal(existsSync(ghLog), false, 'inbox never called gh');
    assert.equal(eventCount(wt1, 'WS1'), eventsBefore);
    assert.equal(git(wt1, 'rev-parse', 'HEAD'), headBefore);
    assert.equal(git(wt1, 'status', '--porcelain'), '');
  });
});
