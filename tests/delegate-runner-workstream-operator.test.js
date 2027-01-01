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
import {
  git,
  initGitRepo,
  makeFakeBin,
  readLogRecords,
  runDelegate,
  runDelegateAsync,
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
    return ok(['init', id, '--goal', `goal ${id}`, '--done-when', `done ${id}`, '--plan-review', 'off',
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
    const detachedRes = ws(['init', 'WS-DET', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--home', wtDetached], {}, wtDetached);
    assert.equal(detachedRes.status, 2, detachedRes.stderr);
    assert.equal(existsSync(registryFile('WS-DET')), false);
    assert.equal(eventCount(wtDetached, 'WS-DET'), 0);

    // Unborn branch refusal in an empty repo with no commits.
    const unbornRepo = join(root, 'unborn');
    mkdirSync(unbornRepo, { recursive: true });
    git(unbornRepo, 'init', '-q', '-b', 'main');
    const unbornRes = ws(['init', 'WS-UNBORN', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--home', unbornRepo], {}, unbornRepo);
    assert.equal(unbornRes.status, 2, unbornRes.stderr);

    // Duplicate resolved home refused (even via relative path).
    const dupHome = ws(['init', 'WS-DUP-HOME', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--home', '.'], {}, wt1);
    assert.equal(dupHome.status, 2, dupHome.stderr);
    assert.equal(existsSync(registryFile('WS-DUP-HOME')), false);

    // Closed workstream still blocks duplicate home and duplicate branch.
    ok(['close', '--workstream', 'WS1'], {}, repoDir);
    const dupClosedHome = ws(['init', 'WS-DUP-CLOSED', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
      '--home', wt1], {}, wt1);
    assert.equal(dupClosedHome.status, 2, dupClosedHome.stderr);

    git(repoDir, 'worktree', 'remove', wt1);
    const wtReusedBranch = join(root, 'wt-reused');
    git(repoDir, 'worktree', 'add', '-q', wtReusedBranch, 'feat/one');
    const dupBranch = ws(['init', 'WS-DUP-BRANCH', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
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
    const dupLegacy = ws(['init', 'WS-DUP-LEG', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off',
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

    // Step 2: the open workstream of the folder wins over ATOMIC_SKILLS_WORKSTREAM.
    const step2 = JSON.parse(ok(['status', '--json'],
      { ATOMIC_SKILLS_WORKSTREAM: 'WS2', ATOMIC_SKILLS_SESSION: 'sess-ignored' }, wt1).stdout);
    assert.equal(step2.id, 'WS1');
    // Outside every open home and branch the variable decides.
    const byEnv = JSON.parse(ok(['status', '--json'],
      { ATOMIC_SKILLS_WORKSTREAM: 'WS2' }, repoDir).stdout);
    assert.equal(byEnv.id, 'WS2');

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
    // The variable outranks a closed match, so a closed home never hides the session's work.
    const envOverClosed = JSON.parse(ok(['status', '--json'],
      { ATOMIC_SKILLS_WORKSTREAM: 'WS2' }, sub1).stdout);
    assert.equal(envOverClosed.id, 'WS2');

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

  describe('say, add --next, and single-use consent', () => {
    const CAPTURED_RE = /captured as (m-[0-9a-f]{8})/;
    const REVIEWED = 'Reviewed; no findings.\nTOTAL major=0 medium=0 minor=0\n';

    function readEvents(home, id) {
      const dir = join(home, '.atomic-skills', 'workstreams', id, 'events');
      if (!existsSync(dir)) return [];
      return readdirSync(dir).sort().map((name) => ({
        name,
        event: JSON.parse(readFileSync(join(dir, name), 'utf8')),
      }));
    }

    function readInbox(id) {
      const path = join(localDir(id), 'inbox.jsonl');
      if (!existsSync(path)) return [];
      return readFileSync(path, 'utf8').trim().split('\n')
        .filter(Boolean).map((line) => JSON.parse(line));
    }

    function sayCapture(text, extra = [], env = {}, cwd = repoDir) {
      const res = ok(['say', '--text', text, ...extra], env, cwd);
      const match = res.stdout.match(CAPTURED_RE);
      assert.ok(match, res.stdout);
      return { id: match[1], res };
    }

    function hookCapture(prompt, session = 's1', cwd = repoDir) {
      const payload = JSON.stringify({
        hook_event_name: 'UserPromptSubmit', session_id: session, cwd, prompt,
      });
      const res = runDelegate(['workstream', 'hook'], baseEnv, cwd, payload);
      assert.equal(res.status, 0, res.stderr);
      const match = res.stdout.match(CAPTURED_RE);
      assert.ok(match, res.stdout);
      return { id: match[1], res };
    }

    function writeRawEvent(home, id, name, payload) {
      const dir = join(home, '.atomic-skills', 'workstreams', id, 'events');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), JSON.stringify(payload));
    }

    it('say feeds decide and approve end-to-end without hooks', () => {
      initWs('WS', repoDir);
      const cardPath = join(root, 'card.md');
      const reviewCardPath = join(root, 'review.md');
      writeFileSync(cardPath, '# C1\nDo work.\n');
      writeFileSync(reviewCardPath,
        '# Review\n`git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n');
      const fakes = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude']);
      const seqDir = join(root, 'seq');
      mkdirSync(seqDir, { recursive: true });
      writeFileSync(join(seqDir, 'step_0.json'), JSON.stringify({ FAKE_COMMIT_FILE: 'f.txt' }));
      writeFileSync(join(seqDir, 'step_1.json'), JSON.stringify({}));
      const pipeEnv = {
        ...baseEnv,
        PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
        DELEGATE_PEAK_WINDOWS: '',
        FAKE_SEQ_DIR: seqDir,
        FAKE_STDOUT: REVIEWED,
        FAKE_LAST_MESSAGE: REVIEWED,
      };

      ok(['add', 'decision', '--id', 'D1', '--title', 'ship?', '--option', 'yes',
        '--option', 'no', '--recommendation', 'yes']);
      ok(['add', 'card', '--id', 'C1', '--title', 'c1', '--role', 'implement',
        '--route', 'flash', '--review-route', 'codex-review', '--gate', 'true',
        '--branch', 'feat/c1', '--worktree', join(root, 'wt-c1'),
        '--card', cardPath, '--review-card', reviewCardPath]);

      const dMsg = sayCapture('yes, ship it', ['--session', 'op-1']);
      ok(['decide', 'D1', '--answer', 'yes', '--message', dMsg.id]);
      const dStatus = JSON.parse(ok(['status', '--json']).stdout);
      assert.equal(dStatus.items.find((item) => item.id === 'D1').state, 'answered');

      // Test fixture step (orchestrator /batch records approve, never operator skill).
      const aMsg = sayCapture('approved for c1', ['--session', 'op-1']);
      ok(['approve', '--message', aMsg.id, '--route', 'flash',
        '--review-route', 'codex-review']);
      assert.deepEqual(readInbox('WS').map((row) => [row.id, row.session]),
        [[dMsg.id, 'op-1'], [aMsg.id, 'op-1']]);
      const next = JSON.parse(ok(['next', '--json']).stdout);
      assert.equal(next.action.kind, 'pipeline');
      assert.equal(next.action.item, 'C1');

      const pipe = runDelegate(['pipeline', '--workstream', 'WS', '--item', 'C1'], pipeEnv, repoDir);
      assert.equal(pipe.status, 0, pipe.stderr);
      const rec = readLogRecords(atomicHome)
        .filter((entry) => entry.kind === 'pipeline' && entry.id === 'C1').at(-1);
      assert.equal(rec.outcome, 'reviewed');
    });

    it('refuses reuse of a message id across decide, approve, and triage, and refuses nonexistent ids', () => {
      initWs('WS', repoDir);
      ok(['add', 'decision', '--id', 'D1', '--title', 'q1', '--option', 'a',
        '--option', 'b', '--recommendation', 'a']);
      ok(['add', 'decision', '--id', 'D2', '--title', 'q2', '--option', 'a',
        '--option', 'b', '--recommendation', 'a']);
      ok(['add', 'decision', '--id', 'D3', '--title', 'q3', '--option', 'a',
        '--option', 'b', '--recommendation', 'a']);

      const mDecide = sayCapture('pick a');
      ok(['decide', 'D1', '--answer', 'a', '--message', mDecide.id]);
      const mApprove = sayCapture('ok route');
      ok(['approve', '--message', mApprove.id, '--route', 'flash',
        '--review-route', 'codex-review']);
      const mTriaged = sayCapture('noise');
      ok(['triage', mTriaged.id, '--no-demand']);

      const headBefore = git(repoDir, 'rev-parse', 'HEAD');
      const eventsBefore = eventCount(repoDir, 'WS');
      const refusals = [
        ['decide', 'D2', '--answer', 'b', '--message', mDecide.id],
        ['approve', '--message', mDecide.id, '--route', 'flash', '--review-route', 'codex-review'],
        ['approve', '--message', mApprove.id, '--route', 'codex', '--review-route', 'codex-review'],
        ['decide', 'D2', '--answer', 'b', '--message', mApprove.id],
        ['decide', 'D2', '--answer', 'b', '--message', mTriaged.id],
        ['approve', '--message', mTriaged.id, '--route', 'flash', '--review-route', 'codex-review'],
        ['decide', 'D2', '--answer', 'b', '--message', 'm-does-not-exist'],
        ['approve', '--message', 'm-does-not-exist', '--route', 'flash',
          '--review-route', 'codex-review'],
      ];
      for (const args of refusals) {
        const res = ws(args);
        assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr}`);
        assert.equal(git(repoDir, 'rev-parse', 'HEAD'), headBefore, args.join(' '));
        assert.equal(eventCount(repoDir, 'WS'), eventsBefore, args.join(' '));
      }

      const fresh = sayCapture('fresh answer');
      ok(['decide', 'D2', '--answer', 'b', '--message', fresh.id]);
      const freshApprove = sayCapture('fresh approval');
      ok(['approve', '--message', freshApprove.id, '--route', 'codex',
        '--review-route', 'codex-review']);
      assert.equal(eventCount(repoDir, 'WS'), eventsBefore + 4);
    });

    it('say writes only outside-repo local inbox.jsonl with source cli and shares hook parity', () => {
      initWs('WS', repoDir);
      const headBefore = git(repoDir, 'rev-parse', 'HEAD');
      const eventsBefore = eventCount(repoDir, 'WS');

      const cliOut = sayCapture('cli text', [], { ATOMIC_SKILLS_SESSION: 'env-sess' });
      assert.equal(existsSync(join(repoDir, '.atomic-skills', 'workstreams', 'WS', 'inbox.jsonl')),
        false);
      assert.ok(existsSync(join(localDir('WS'), 'inbox.jsonl')));
      assert.equal(eventCount(repoDir, 'WS'), eventsBefore);
      assert.equal(git(repoDir, 'rev-parse', 'HEAD'), headBefore);
      assert.equal(git(repoDir, 'status', '--porcelain'), '');

      const hookOut = hookCapture('hook text', 'hook-sess');
      assert.equal(cliOut.res.stdout.trim(),
        `workstream WS: captured as ${cliOut.id}; untriaged: ${cliOut.id}`);
      assert.equal(hookOut.res.stdout.trim(),
        `workstream WS: captured as ${hookOut.id}; untriaged: ${cliOut.id}, ${hookOut.id}`);

      const jsonRes = ok(['say', '--text', 'json msg', '--json'], {}, repoDir);
      const jsonObj = JSON.parse(jsonRes.stdout);
      assert.deepEqual(Object.keys(jsonObj).sort(), ['at', 'id', 'session', 'source', 'text']);
      assert.equal(jsonObj.session, null);
      assert.equal(jsonObj.source, 'cli');
      assert.equal(jsonObj.text, 'json msg');

      const rows = readInbox('WS');
      assert.equal(rows.length, 3);
      assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'id', 'session', 'source', 'text']);
      assert.deepEqual(Object.keys(rows[1]).sort(), ['at', 'id', 'session', 'source', 'text']);
      assert.equal(rows[0].source, 'cli');
      assert.equal(rows[0].session, 'env-sess');
      assert.equal(rows[1].source, 'hook');
      assert.equal(rows[1].session, 'hook-sess');

      // Ten-id truncation + "+N" works identically via say.
      for (let i = 0; i < 8; i += 1) sayCapture(`extra ${i}`);
      const eleventh = sayCapture('eleventh');
      assert.ok(eleventh.res.stdout.trim().endsWith(', +2'), eleventh.res.stdout);
    });

    it('say keeps legacy untriaged messages valid and refuses invalid text or unresolved workstreams', () => {
      const wt1 = makeWorktree('wt1', 'feat/one');
      const wt2 = makeWorktree('wt2', 'feat/two');
      initWs('WS1', wt1);
      writeInbox('WS1', [
        { id: 'm-legacy', at: '2026-01-01T00:00:00+00:00', session: 's0', text: 'old msg' },
      ]);
      const nextMsg = sayCapture('after legacy', [], {}, wt1);
      assert.equal(nextMsg.res.stdout.trim(),
        `workstream WS1: captured as ${nextMsg.id}; untriaged: m-legacy, ${nextMsg.id}`);
      const inbox = JSON.parse(ok(['inbox', '--json'], {}, wt1).stdout);
      assert.equal(Object.hasOwn(inbox.messages[0], 'source'), false);
      assert.equal(inbox.messages[1].source, 'cli');

      for (const bad of [
        ['say'],
        ['say', '--text', ''],
        ['say', '--text', '   \t\n '],
        ['say', '--text', 'hi', '--workstream', 'NOPE'],
      ]) {
        assert.equal(ws(bad, {}, wt1).status, 2, bad.join(' '));
      }
      assert.equal(ws(['say', '--text', 'outside'], {}, emptyHome).status, 2);

      initWs('WS2', wt2);
      assert.equal(ws(['say', '--text', 'ambiguous'], {}, repoDir).status, 2);
      assert.equal(readInbox('WS1').length, 2);
    });

    it('refuses every write to a closed workstream and still reads it', () => {
      const wt1 = makeWorktree('wt1', 'feat/one');
      const wt2 = makeWorktree('wt2', 'feat/two');
      const card = join(root, 'late-card.md');
      writeFileSync(card, '# late\n');
      initWs('WS1', wt1);
      initWs('WS2', wt2);
      ok(['add', 'decision', '--id', 'D1', '--title', 'q', '--option', 'a',
        '--option', 'b', '--recommendation', 'a'], {}, wt1);
      const used = sayCapture('drop it', [], {}, wt1);
      ok(['triage', used.id, '--no-demand'], {}, wt1);
      ok(['drop', 'D1', '--reason', 'gone'], {}, wt1);
      ok(['close'], {}, wt1);

      const headBefore = git(wt1, 'rev-parse', 'HEAD');
      const eventsBefore = eventCount(wt1, 'WS1');
      const inboxBefore = readInbox('WS1');
      for (const args of [
        ['say', '--text', 'late'],
        ['add', 'inbox', '--id', 'LATE', '--title', 't', '--text', 'x'],
        ['add', 'operator_task', '--id', 'LATE', '--title', 't', '--next'],
        ['card', 'D1', '--card', card],
        ['triage', used.id, '--no-demand'],
        ['decide', 'D1', '--answer', 'a', '--message', used.id],
        ['approve', '--message', used.id, '--route', 'flash', '--review-route', 'codex-review'],
        ['done', 'D1', '--note', 'n'],
        ['drop', 'D1', '--reason', 'r'],
        ['edit', 'D1', '--title', 'other'],
        ['policy', 'set', '--max-parallel', '2', '--message', used.id],
        ['batch', 'open', 'B1', '--state', '/state.md', '--weekly-pct', '1'],
        ['batch', 'usage', '--weekly-pct', '1'],
        ['batch', 'close', '--weekly-pct', '1'],
      ]) {
        const res = ws(args, {}, wt1);
        assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr}`);
        assert.match(res.stderr, /workstream "WS1" is closed/, args.join(' '));
      }
      assert.equal(eventCount(wt1, 'WS1'), eventsBefore);
      assert.equal(git(wt1, 'rev-parse', 'HEAD'), headBefore);
      assert.equal(git(wt1, 'status', '--porcelain'), '');
      assert.deepEqual(readInbox('WS1'), inboxBefore);

      // Reads keep working, and an explicit id reaches the open workstream from here.
      assert.equal(JSON.parse(ok(['status', '--json'], {}, wt1).stdout).id, 'WS1');
      sayCapture('for the open one', ['--workstream', 'WS2'], {}, wt1);
      assert.equal(readInbox('WS2').length, 1);
    });

    it('refuses writes when the home no longer shows the workstream events', () => {
      const wt1 = makeWorktree('wt1', 'feat/one');
      const wt2 = makeWorktree('wt2', 'feat/two');
      initWs('WS1', wt1);
      initWs('WS2', wt2);
      ok(['close'], {}, wt1);
      git(wt1, 'checkout', '-q', '-b', 'feat/unrelated', 'main');
      const headBefore = git(wt1, 'rev-parse', 'HEAD');
      git(repoDir, 'worktree', 'remove', '--force', wt2);

      for (const [id, home] of [['WS1', wt1], ['WS2', wt2]]) {
        for (const args of [
          ['say', '--text', 'late'],
          ['add', 'inbox', '--id', 'LATE', '--title', 't', '--text', 'x'],
          ['batch', 'open', 'B1', '--state', '/state.md', '--weekly-pct', '1'],
          ['batch', 'usage', '--weekly-pct', '1'],
          ['batch', 'close', '--weekly-pct', '1'],
          ['close'],
        ]) {
          const res = ws([...args, '--workstream', id]);
          assert.equal(res.status, 2, `${id} ${args.join(' ')}\n${res.stderr}`);
          assert.ok(res.stderr.includes(`workstream "${id}" has no readable events in ${home}`),
            res.stderr);
        }
        assert.equal(readInbox(id).length, 0);
      }
      assert.equal(git(wt1, 'rev-parse', 'HEAD'), headBefore);
      assert.equal(git(wt1, 'status', '--porcelain'), '');
      assert.equal(existsSync(wt2), false);
    });

    it('stores message text in decided/approved events only when store_messages is true', () => {
      const wt1 = makeWorktree('wt1', 'feat/one');
      const wt2 = makeWorktree('wt2', 'feat/two');
      initWs('WS1', wt1);
      ok(['add', 'decision', '--id', 'D1', '--title', 'q', '--option', 'y',
        '--option', 'n', '--recommendation', 'y'], {}, wt1);
      const m1 = sayCapture('secret decision', [], {}, wt1);
      const m2 = sayCapture('secret approval', [], {}, wt1);
      ok(['decide', 'D1', '--answer', 'y', '--message', m1.id], {}, wt1);
      ok(['approve', '--message', m2.id, '--route', 'flash',
        '--review-route', 'codex-review'], {}, wt1);

      const evs1 = readEvents(wt1, 'WS1').map((entry) => entry.event);
      const decided1 = evs1.find((event) => event.type === 'decided').data;
      assert.equal(decided1.message, m1.id);
      assert.equal(decided1.message_sha256,
        createHash('sha256').update('secret decision').digest('hex'));
      assert.equal('text' in decided1, false);
      const approved1 = evs1.find((event) => event.type === 'approved').data;
      assert.deepEqual(approved1.message, {
        id: m2.id, sha256: createHash('sha256').update('secret approval').digest('hex'),
      });
      assert.equal('text' in approved1, false);
      assert.equal('message_sha256' in approved1, false);

      // store_messages: true fixture (raw workstream_created event, as in existing tests).
      initWs('WS2', wt2);
      writeRawEvent(wt2, 'WS2', '20990101T000000000001Z-00000001.json', {
        id: '00000001', at: '2099-01-01T00:00:00+00:00', machine: 'm', session: null,
        type: 'workstream_created',
        data: { goal: 'g', done_when: 'd', integration_ref: 'main',
          policy: { max_parallel: 2, push: 'manual', store_messages: true } },
      });
      ok(['add', 'decision', '--id', 'D2', '--title', 'q2', '--option', 'y',
        '--option', 'n', '--recommendation', 'y', '--workstream', 'WS2'], {}, wt2);
      const m3 = sayCapture('stored decision', [], {}, wt2);
      const m4 = sayCapture('stored approval', [], {}, wt2);
      ok(['decide', 'D2', '--answer', 'y', '--message', m3.id, '--workstream', 'WS2'], {}, wt2);
      ok(['approve', '--message', m4.id, '--route', 'flash',
        '--review-route', 'codex-review', '--workstream', 'WS2'], {}, wt2);

      const evs2 = readEvents(wt2, 'WS2').map((entry) => entry.event);
      assert.equal(evs2.find((event) => event.type === 'decided').data.text, 'stored decision');
      assert.equal(evs2.find((event) => event.type === 'approved').data.text, 'stored approval');
    });

    it('add --next keeps items outside the open leva without blocking batch close and adopts them later', () => {
      initWs('WS', repoDir);
      ok(['add', 'operator_task', '--id', 'PRE', '--title', 'pre', '--next']);
      const preItem = readEvents(repoDir, 'WS')
        .find((entry) => entry.event.type === 'item_created').event.data.item;
      assert.equal('batch' in preItem, false);

      ok(['batch', 'open', '1', '--state', '/tmp/s.md', '--weekly-pct', '10']);
      ok(['add', 'operator_task', '--id', 'IN-LEVA', '--title', 'inside']);
      ok(['add', 'decision', '--id', 'NEXT-DEC', '--title', 'later?',
        '--option', 'a', '--option', 'b', '--recommendation', 'a', '--next']);
      ok(['add', 'inbox', '--id', 'NEXT-IN', '--title', 'later tip', '--text', 'tip', '--next']);

      const created = Object.fromEntries(readEvents(repoDir, 'WS')
        .filter((entry) => entry.event.type === 'item_created')
        .map((entry) => [entry.event.data.item.id, entry.event.data.item]));
      assert.equal(created['IN-LEVA'].batch, '1');
      assert.equal('batch' in created['NEXT-DEC'], false);
      assert.equal('batch' in created['NEXT-IN'], false);

      const nextOpen = JSON.parse(ok(['next', '--json']).stdout);
      assert.deepEqual(nextOpen.operator.map((entry) => entry.item), ['IN-LEVA']);
      assert.equal(nextOpen.action, null);
      assert.ok(nextOpen.outside.some((entry) => entry.item === 'NEXT-DEC'));
      assert.ok(nextOpen.outside.some((entry) => entry.item === 'NEXT-IN'));

      ok(['done', 'IN-LEVA', '--note', 'done']);
      const closed = ok(['batch', 'close', '--weekly-pct', '15']);
      assert.match(closed.stdout, /LEVA 1 FECHADA/);
      const closeEv = readEvents(repoDir, 'WS')
        .find((entry) => entry.event.type === 'batch_closed').event.data;
      assert.ok(closeEv.carried.includes('NEXT-DEC'));

      const opened2 = ok(['batch', 'open', '2', '--state', '/tmp/s.md', '--weekly-pct', '15',
        '--item', 'NEXT-IN']);
      assert.match(opened2.stdout, /NEXT-DEC/);
      assert.match(opened2.stdout, /NEXT-IN/);
      const next2 = JSON.parse(ok(['next', '--json']).stdout);
      assert.equal(next2.action.item, 'NEXT-IN');
      assert.ok(next2.operator.some((entry) => entry.item === 'NEXT-DEC'));
    });

    it('keeps inbox.jsonl valid JSONL across sequential and concurrent captures', async () => {
      initWs('WS', repoDir);
      const seq1 = sayCapture('seq 1');
      const seq2 = hookCapture('seq hook', 's-hook');
      const [c1, c2] = await Promise.all([
        runDelegateAsync(['workstream', 'say', '--text', 'conc 1', '--json'], baseEnv, repoDir).done,
        runDelegateAsync(['workstream', 'say', '--text', 'conc 2', '--json'], baseEnv, repoDir).done,
      ]);
      assert.equal(c1.status, 0, c1.stderr);
      assert.equal(c2.status, 0, c2.stderr);
      const obj1 = JSON.parse(c1.stdout);
      const obj2 = JSON.parse(c2.stdout);
      const rows = readInbox('WS');
      assert.equal(rows.length, 4);
      assert.deepEqual(new Set(rows.map((row) => row.id)),
        new Set([seq1.id, seq2.id, obj1.id, obj2.id]));
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), ['at', 'id', 'session', 'source', 'text']);
      }
      const sourcesById = Object.fromEntries(rows.map((row) => [row.id, row.source]));
      assert.equal(sourcesById[seq1.id], 'cli');
      assert.equal(sourcesById[seq2.id], 'hook');
      assert.equal(sourcesById[obj1.id], 'cli');
      assert.equal(sourcesById[obj2.id], 'cli');
    });

    function assertRefusedWithoutMutation(id, args) {
      const eventsBefore = eventCount(repoDir, id);
      const headBefore = git(repoDir, 'rev-parse', 'HEAD');
      const res = ws(args);
      assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr}`);
      assert.equal(eventCount(repoDir, id), eventsBefore, args.join(' '));
      assert.equal(git(repoDir, 'rev-parse', 'HEAD'), headBefore, args.join(' '));
    }

    function assertNextShape(nextObj) {
      for (const entry of nextObj.operator) {
        assert.equal(Object.hasOwn(entry, 'actor'), false, `unexpected actor on ${entry.item}`);
      }
      for (const entry of nextObj.parallel) {
        assert.equal(entry.actor, 'agent', `expected agent actor on ${entry.item}`);
      }
    }

    function assertOnlyWorkstreamCommits(baseHead, id) {
      const prefix = `.atomic-skills/workstreams/${id}/`;
      const commits = git(repoDir, 'rev-list', `${baseHead}..HEAD`).split('\n').filter(Boolean);
      assert.ok(commits.length > 0, 'expected workstream commits');
      for (const hash of commits) {
        const files = git(repoDir, 'show', '--name-only', '--format=', hash).split('\n').filter(Boolean);
        assert.ok(files.length > 0, `empty commit ${hash}`);
        for (const file of files) {
          assert.ok(file.startsWith(prefix), `commit ${hash} touched outside ${prefix}: ${file}`);
        }
      }
    }

    function setupLeva1Workstream(stateFile) {
      const cardPath = join(root, 'c1.md');
      const reviewCardPath = join(root, 'c1-review.md');
      writeFileSync(stateFile, '# Living State\n');
      writeFileSync(cardPath, '# C1\nImplement feature.\n');
      writeFileSync(reviewCardPath, '# Review\nTOTAL major=0 medium=0 minor=0\n');
      initWs('WS', repoDir);
      ok(['add', 'decision', '--id', 'D1', '--title', 'ship?', '--option', 'yes',
        '--option', 'no', '--recommendation', 'yes']);
      ok(['add', 'operator_task', '--id', 'O1', '--title', 'verify release notes']);
      ok(['add', 'card', '--id', 'C1', '--title', 'implement c1', '--role', 'implement',
        '--route', 'flash', '--review-route', 'codex-review', '--gate', 'true',
        '--branch', 'feat/c1', '--worktree', join(root, 'wt-c1'),
        '--card', cardPath, '--review-card', reviewCardPath]);
      ok(['add', 'card', '--id', 'C2', '--title', 'draft c2', '--role', 'implement',
        '--route', 'flash', '--review-route', 'codex-review', '--gate', 'true',
        '--branch', 'feat/c2', '--worktree', join(root, 'wt-c2')]);
      ok(['add', 'inbox', '--id', 'IN1', '--title', 'operator note',
        '--text', 'secret inbox item text']);
      ok(['add', 'decision', '--id', 'OUT-DEC', '--title', 'outside decision?',
        '--option', 'yes', '--option', 'no', '--recommendation', 'yes']);
      const m0 = sayCapture('secret inbox message text', ['--session', 'op-pre']);
      ok(['batch', 'open', '1', '--state', stateFile, '--weekly-pct', '10',
        '--item', 'D1', '--item', 'O1', '--item', 'C1', '--item', 'C2', '--item', 'IN1']);
      return m0;
    }

    function verifyInitialReadsAndPrivacy(m0) {
      const listJson = JSON.parse(ok(['list', '--json']).stdout);
      assert.deepEqual(listJson.workstreams.map((w) => [w.id, w.open, w.bound, w.batch]), [
        ['WS', true, true, { id: '1', open: true, can_close: false }],
      ]);
      const inboxJson = JSON.parse(ok(['inbox', '--json']).stdout);
      assert.equal(inboxJson.messages[0].id, m0.id);
      assert.equal(inboxJson.messages[0].text, 'secret inbox message text');
      assert.equal(inboxJson.items[0].id, 'IN1');
      assert.equal(inboxJson.items[0].text, 'secret inbox item text');
      assert.equal(existsSync(ghLog), false, 'list and inbox must not call gh');

      const statusJson = JSON.parse(ok(['status', '--json']).stdout);
      assert.equal(statusJson.items.find((i) => i.id === 'IN1').text, 'secret inbox item text');
      for (const item of statusJson.items) {
        assert.equal(Object.hasOwn(item, 'state'), true, `missing state on ${item.id}`);
      }
      assert.deepEqual(
        Object.fromEntries(statusJson.items.map((i) => [i.id, i.state])),
        {
          D1: 'open',
          O1: 'open',
          C1: 'written',
          C2: 'draft',
          IN1: 'untriaged',
          'OUT-DEC': 'open',
        },
      );
      assert.equal(JSON.stringify(statusJson).includes('secret inbox message text'), false);

      const hookCtx = runDelegate(['workstream', 'hook'], baseEnv, repoDir, JSON.stringify({
        hook_event_name: 'SessionStart', session_id: 'obs-sess', cwd: repoDir,
      }));
      assert.equal(hookCtx.status, 0, hookCtx.stderr);
      for (const textOut of [ok(['status']).stdout, ok(['next']).stdout, hookCtx.stdout]) {
        assert.equal(textOut.includes('secret inbox item text'), false);
        assert.equal(textOut.includes('secret inbox message text'), false);
        assert.equal(textOut.includes('LEVA 1 FECHADA'), false);
      }
    }

    it('proves the hook-free operator <-> orchestrator loop across leva open, close refusal, approval, batch close, leva 2 adoption, and workstream close', () => {
      const baseHead = git(repoDir, 'rev-parse', 'HEAD');
      const stateFile = join(root, 'ESTADO.md');
      const m0 = setupLeva1Workstream(stateFile);
      verifyInitialReadsAndPrivacy(m0);

      // Step 1: operator say + decide, triage, add --next, and explicit current-leva add.
      const mDec = sayCapture('yes, choose yes', ['--session', 'op-1']);
      ok(['decide', 'D1', '--answer', 'yes', '--message', mDec.id]);
      assertRefusedWithoutMutation('WS', ['decide', 'OUT-DEC', '--answer', 'yes', '--message', mDec.id]);
      assertRefusedWithoutMutation('WS', [
        'approve', '--message', mDec.id, '--route', 'flash', '--review-route', 'codex-review',
      ]);

      ok(['triage', m0.id, 'IN1', '--no-demand']);
      assertRefusedWithoutMutation('WS', ['decide', 'OUT-DEC', '--answer', 'yes', '--message', m0.id]);
      assertRefusedWithoutMutation('WS', [
        'approve', '--message', m0.id, '--route', 'flash', '--review-route', 'codex-review',
      ]);

      const nextMid = JSON.parse(ok(['next', '--json']).stdout);
      assertNextShape(nextMid);
      assert.equal(nextMid.action.actor, 'operator');
      assert.equal(nextMid.action.kind, 'approve_route');
      assert.deepEqual(nextMid.operator.map((e) => e.item), ['O1']);
      assert.ok(nextMid.parallel.some((e) => e.item === 'C2' && e.actor === 'agent'));
      assert.ok(nextMid.outside.some((e) => e.item === 'OUT-DEC'));

      ok(['add', 'operator_task', '--id', 'NEXT-OP', '--title', 'next leva task', '--next']);
      ok(['add', 'operator_task', '--id', 'CURR-OP', '--title', 'urgent leva 1 task']);
      const nextWithAdds = JSON.parse(ok(['next', '--json']).stdout);
      assertNextShape(nextWithAdds);
      assert.deepEqual(nextWithAdds.operator.map((e) => e.item), ['O1', 'CURR-OP']);
      assert.ok(nextWithAdds.outside.some((e) => e.item === 'NEXT-OP'));
      assert.ok(nextWithAdds.outside.some((e) => e.item === 'OUT-DEC'));
      assert.equal(ws(['batch', 'close', '--weekly-pct', '12']).status, 1);

      // Step 2: workstream close refuses with current-leva item open and writes no event.
      const eventsBeforeCloseRefusal = eventCount(repoDir, 'WS');
      const closeRefusal = ws(['close']);
      assert.equal(closeRefusal.status, 1);
      assert.match(closeRefusal.stdout, /^open items:.*\bCURR-OP\b/m);
      assert.equal(eventCount(repoDir, 'WS'), eventsBeforeCloseRefusal);

      // Step 3: resolve current-leva operator items; --next stays outside Leva 1.
      ok(['done', 'CURR-OP', '--note', 'done in leva 1']);
      ok(['done', 'O1', '--note', 'done in leva 1']);
      const nextQueueEmpty = JSON.parse(ok(['next', '--json']).stdout);
      assert.deepEqual(nextQueueEmpty.operator, []);
      assert.ok(nextQueueEmpty.outside.some((e) => e.item === 'NEXT-OP'));

      // Step 4: orchestrator fixture captures yes via say and records approve --message <id>.
      const mApprove = sayCapture('yes, approve flash and codex-review', ['--session', 'orch-1']);
      ok(['approve', '--message', mApprove.id, '--route', 'flash', '--review-route', 'codex-review']);
      assertRefusedWithoutMutation('WS', [
        'approve', '--message', mApprove.id, '--route', 'codex', '--review-route', 'codex-review',
      ]);
      assertRefusedWithoutMutation('WS', [
        'decide', 'OUT-DEC', '--answer', 'yes', '--message', mApprove.id,
      ]);

      const statusApproved = JSON.parse(ok(['status', '--json']).stdout);
      assert.deepEqual(statusApproved.approval.route, ['flash']);
      assert.deepEqual(statusApproved.untriaged_messages, []);
      for (const item of statusApproved.items) {
        assert.equal(Object.hasOwn(item, 'state'), true, `missing state on ${item.id}`);
      }
      assert.deepEqual(
        Object.fromEntries(statusApproved.items.map((i) => [i.id, i.state])),
        {
          D1: 'answered',
          O1: 'closed',
          C1: 'written',
          C2: 'draft',
          IN1: 'triaged',
          'OUT-DEC': 'open',
          'NEXT-OP': 'open',
          'CURR-OP': 'closed',
        },
      );
      const nextApproved = JSON.parse(ok(['next', '--json']).stdout);
      assertNextShape(nextApproved);
      assert.equal(nextApproved.action.kind, 'pipeline');
      assert.equal(nextApproved.action.item, 'C1');

      // Executor choice: resolve Leva 1 cards via allowed `drop` so no pipeline/advance runs.
      ok(['drop', 'C1', '--reason', 'closed without pipeline in operator loop test']);
      ok(['drop', 'C2', '--reason', 'closed without pipeline in operator loop test']);

      // Step 5: close Leva 1; --next stays outside members, carried includes it, fixed line prints.
      const batchClose1 = ok(['batch', 'close', '--weekly-pct', '15']);
      assert.match(batchClose1.stdout, /^LEVA 1 FECHADA\. Agora: \/clear$/m);
      const evsAfter1 = readEvents(repoDir, 'WS').map((entry) => entry.event);
      const closeEv1 = evsAfter1.find((e) => e.type === 'batch_closed' && e.data.batch === '1').data;
      assert.deepEqual(closeEv1.carried, ['OUT-DEC', 'NEXT-OP']);
      for (const ev of evsAfter1.filter((e) => e.type === 'decided' || e.type === 'approved')) {
        assert.equal('text' in ev.data, false, 'store_messages=false must omit text');
      }

      const nextBetween = JSON.parse(ok(['next', '--json']).stdout);
      assert.equal(Object.hasOwn(nextBetween, 'outside'), false);
      const statusBetween = JSON.parse(ok(['status', '--json']).stdout);
      assert.equal(statusBetween.batch.open, false);
      assert.equal(ok(['status']).stdout.includes('LEVA 1 FECHADA'), false);
      assert.equal(ok(['next']).stdout.includes('LEVA 1 FECHADA'), false);

      // Step 6: open Leva 2 while workstream is open, adopting carried/--next into Leva 2 scope.
      const batchOpen2 = ok(['batch', 'open', '2', '--state', stateFile, '--weekly-pct', '15']);
      assert.match(batchOpen2.stdout, /adopted: OUT-DEC, NEXT-OP/);
      const nextLeva2 = JSON.parse(ok(['next', '--json']).stdout);
      assertNextShape(nextLeva2);
      assert.deepEqual(nextLeva2.operator.map((e) => e.item), ['OUT-DEC', 'NEXT-OP']);
      assert.deepEqual(nextLeva2.outside, []);

      // Step 7: resolve Leva 2 items, close Leva 2, then close the workstream.
      const mOutDec = sayCapture('yes, decide out-dec', ['--session', 'op-2']);
      ok(['decide', 'OUT-DEC', '--answer', 'yes', '--message', mOutDec.id]);
      ok(['done', 'NEXT-OP', '--note', 'done in leva 2']);
      const batchClose2 = ok(['batch', 'close', '--weekly-pct', '20']);
      assert.match(batchClose2.stdout, /^LEVA 2 FECHADA\. Agora: \/clear$/m);

      const wsClosed = ok(['close']);
      assert.match(wsClosed.stdout, /workstream WS closed/);
      const finalEvents = readEvents(repoDir, 'WS').map((entry) => entry.event);
      assert.ok(finalEvents.some((e) => e.type === 'workstream_closed'));
      assertOnlyWorkstreamCommits(baseHead, 'WS');
      assert.equal(git(repoDir, 'status', '--porcelain'), '');
      assert.equal(existsSync(ghLog), false);
      const runKinds = readLogRecords(atomicHome).map((rec) => rec.kind);
      assert.equal(runKinds.includes('pipeline'), false);
      assert.equal(runKinds.includes('run'), false);
    });
  });
});
