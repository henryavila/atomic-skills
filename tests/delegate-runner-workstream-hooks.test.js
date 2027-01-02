import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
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

const CAPTURED_RE = /captured as (m-[0-9a-f]{8})/;

describe('delegate.py workstream hook and bind', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let errorLog;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-hooks-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    errorLog = join(atomicHome, 'delegate', 'workstreams', 'hook-errors.log');
    baseEnv = {
      HOME: emptyHome,
      DELEGATE_GH: join(root, 'gh-not-installed'),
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

  function ok(args, env = {}, cwd = repoDir) {
    const res = ws(args, env, cwd);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }

  function payload(event, extra = {}) {
    return JSON.stringify({
      hook_event_name: event,
      session_id: 'sess-1',
      cwd: repoDir,
      ...extra,
    });
  }

  function hook(event, extra = {}, env = {}) {
    return runDelegate(['workstream', 'hook'],
      { ...baseEnv, ...env }, repoDir, payload(event, extra));
  }

  function hookRaw(raw, env = {}, cwd = repoDir) {
    return runDelegate(['workstream', 'hook'], { ...baseEnv, ...env }, cwd, raw);
  }

  function captured(res) {
    assert.equal(res.status, 0, res.stderr);
    const found = res.stdout.match(CAPTURED_RE);
    assert.ok(found, `no captured id in: ${res.stdout}`);
    return found[1];
  }

  function stopReason(res) {
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    const value = JSON.parse(res.stdout);
    assert.equal(value.decision, 'block');
    return value.reason;
  }

  function statusJson(id, env = {}) {
    return JSON.parse(ok(['status', '--workstream', id, '--json'], env).stdout);
  }

  function init(id, extra = [], home = repoDir) {
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', home, '--integration-ref', 'main', ...extra]);
  }

  function bind(id, session, env = {}) {
    return ok(['bind', id, '--session', session], env);
  }

  function bindingFile(session) {
    return join(atomicHome, 'delegate', 'workstreams', 'sessions', `${session}.json`);
  }

  function localInbox(id) {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id, 'inbox.jsonl');
  }

  function inboxMessages(id) {
    return readFileSync(localInbox(id), 'utf8').trim().split('\n')
      .filter(Boolean).map((line) => JSON.parse(line));
  }

  it('captures two prompts, lists them as untriaged and blocks Stop until they are triaged', () => {
    init('WS');
    const first = captured(hook('UserPromptSubmit', { prompt: 'first demand' }));
    const second = captured(hook('UserPromptSubmit', { prompt: 'second demand' }));
    assert.notEqual(first, second);

    const messages = inboxMessages('WS');
    assert.deepEqual(messages.map((message) => message.text), ['first demand', 'second demand']);
    assert.deepEqual(messages.map((message) => message.id), [first, second]);
    assert.equal(messages[0].session, 'sess-1');
    assert.ok(messages[0].at);

    const status = statusJson('WS');
    assert.deepEqual(status.untriaged_messages, [first, second]);

    const reason = stopReason(hook('Stop'));
    assert.ok(reason.includes(first), reason);
    assert.ok(reason.includes(second), reason);
    assert.ok(reason.includes('first demand'), reason);
    assert.ok(reason.includes('second demand'), reason);
    assert.ok(reason.includes('workstream triage <ids...> --no-demand'), reason);
    assert.ok(reason.includes('workstream triage <ids...> --covered-by <item>'), reason);
    assert.ok(reason.includes('workstream triage <ids...> --other-workstream <id>'), reason);
    assert.ok(reason.includes('workstream add <type> --id <item> --title <title> --origin <id>'),
      reason);

    ok(['triage', first, second, '--no-demand']);
    const after = hook('Stop');
    assert.equal(after.status, 0);
    assert.equal(after.stdout, '');
  });

  it('says nothing on Stop while stop_hook_active is true, even with untriaged messages', () => {
    init('WS');
    captured(hook('UserPromptSubmit', { prompt: 'still untriaged' }));
    const res = hook('Stop', { stop_hook_active: true });
    assert.equal(res.status, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.equal(statusJson('WS').untriaged_messages.length, 1);
  });

  it('SessionStart prints the status and next and writes the exports once per session', () => {
    init('WS');
    const envFile = join(root, 'session.env');
    writeFileSync(envFile, '# environment of the session\n');

    const first = hook('SessionStart', { source: 'compact' }, { CLAUDE_ENV_FILE: envFile });
    assert.equal(first.status, 0, first.stderr);
    const out = first.stdout;
    assert.match(out, /^workstream WS \(ship it\)$/m);
    assert.match(out, /^goal: ship it$/m);
    assert.match(out, /^done-when: tests pass$/m);
    assert.match(out, /^untriaged messages: 0$/m);
    assert.match(out, /^parallel:$/m);
    assert.match(out, /^idle: all items closed: run workstream close$/m);

    const second = hook('SessionStart', { source: 'resume' }, { CLAUDE_ENV_FILE: envFile });
    assert.equal(second.status, 0, second.stderr);

    const lines = readFileSync(envFile, 'utf8').split('\n');
    assert.equal(lines.filter((line) => line === 'export ATOMIC_SKILLS_SESSION=sess-1').length, 1);
    assert.equal(lines.filter((line) => line === 'export ATOMIC_SKILLS_WORKSTREAM=WS').length, 1);
    assert.ok(lines.includes('# environment of the session'));
  });

  function twoOpen() {
    const wt1 = join(root, 'wt1');
    const wt2 = join(root, 'wt2');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws1', wt1);
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws2', wt2);
    init('WS1', [], wt1);
    init('WS2', [], wt2);
    return { wt1, wt2 };
  }

  it('with two open workstreams an unbound session outside both is told nothing was captured', () => {
    twoOpen();

    const start = hook('SessionStart', { source: 'startup' });
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, /open workstreams: WS1, WS2/);
    assert.match(start.stdout, /workstream say --workstream <id>/);
    assert.equal(start.stdout.includes('workstream bind'), false, start.stdout);

    const lost = hook('UserPromptSubmit', { prompt: 'where does this go?' });
    assert.equal(lost.status, 0, lost.stderr);
    assert.equal(lost.stdout.trim().split('\n').length, 1, lost.stdout);
    assert.match(lost.stdout, /NOT captured/);
    assert.match(lost.stdout, /WS1, WS2/);
    assert.match(lost.stdout, /workstream say --workstream <id>/);
    assert.equal(hook('UserPromptSubmit', { prompt: '  ' }).stdout, '');
    assert.equal(hook('Stop').stdout, '');
    assert.equal(existsSync(localInbox('WS1')), false);
    assert.equal(existsSync(localInbox('WS2')), false);

    bind('WS2', 'sess-1');
    assert.deepEqual(
      JSON.parse(readFileSync(bindingFile('sess-1'), 'utf8')),
      { slug: 'repo', id: 'WS2' },
    );

    const message = captured(hook('UserPromptSubmit', { prompt: 'goes to WS2' }));
    assert.deepEqual(statusJson('WS2').untriaged_messages, [message]);
    assert.deepEqual(statusJson('WS1').untriaged_messages, []);
    assert.ok(stopReason(hook('Stop')).includes(message));
  });

  it('with two open workstreams the folder of the message wins over the session binding', () => {
    const { wt1, wt2 } = twoOpen();
    const nested = join(wt1, 'sub', 'dir');
    mkdirSync(nested, { recursive: true });

    // Unbound, in the home of WS1 and in a folder below it.
    const first = captured(hook('UserPromptSubmit', { prompt: 'unbound', cwd: wt1 }));
    const second = captured(hook('UserPromptSubmit', { prompt: 'below', cwd: nested }));
    assert.equal(existsSync(bindingFile('sess-1')), false, 'the folder binds no session');

    // Bound to WS2, in the home of WS1.
    bind('WS2', 'sess-1');
    const third = captured(hook('UserPromptSubmit', { prompt: 'bound elsewhere', cwd: wt1 }));
    assert.deepEqual(statusJson('WS1').untriaged_messages, [first, second, third]);
    assert.deepEqual(statusJson('WS2').untriaged_messages, []);
    assert.ok(stopReason(hook('Stop', { cwd: wt1 })).includes(third));

    // On the branch of WS1, checked out in another worktree.
    git(wt1, 'checkout', '-q', '-b', 'feat/temp');
    const other = join(root, 'wt-other');
    git(repoDir, 'worktree', 'add', '-q', other, 'feat/ws1');
    git(wt1, 'checkout', '-q', '--ignore-other-worktrees', 'feat/ws1');
    const fourth = captured(hook('UserPromptSubmit', { prompt: 'by branch', cwd: other }));
    assert.ok(statusJson('WS1').untriaged_messages.includes(fourth));

    // In the home of WS2 the same session reaches WS2.
    const fifth = captured(hook('UserPromptSubmit', { prompt: 'home of WS2', cwd: wt2 }));
    assert.deepEqual(statusJson('WS2').untriaged_messages, [fifth]);
  });

  it('the hook and workstream say reach the same workstream in every place', () => {
    const { wt1, wt2 } = twoOpen();
    for (const bound of [null, 'WS1', 'WS2']) {
      for (const [start, cwd] of [[wt1, wt1], [wt1, wt2], [wt1, repoDir], [repoDir, wt1],
        [repoDir, repoDir], [wt2, repoDir]]) {
        const session = `sess-${bound}-${Math.random().toString(16).slice(2)}`;
        const envFile = join(root, `${session}.env`);
        if (bound) bind(bound, session);
        hook('SessionStart', { source: 'startup', session_id: session, cwd: start },
          { CLAUDE_ENV_FILE: envFile });
        const exported = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
        const variable = exported.match(/^export ATOMIC_SKILLS_WORKSTREAM=(.*)$/m);
        const fromHook = hook('UserPromptSubmit',
          { prompt: 'x', session_id: session, cwd }).stdout.match(/^workstream (\S+): captured/);
        const said = ws(['say', '--text', 'x'],
          { ATOMIC_SKILLS_WORKSTREAM: variable ? variable[1] : undefined }, cwd);
        const fromSay = said.stdout.match(/^workstream (\S+): captured/);
        const place = `bound=${bound} start=${start} cwd=${cwd}`;
        assert.equal(fromSay && fromSay[1], fromHook && fromHook[1], place);
        if (!fromHook) assert.equal(said.status, 2, place);
      }
    }
  });

  it('asks git for the folder only with several open workstreams', () => {
    twoOpen();
    const logger = installGitLogger();
    assert.equal(hook('Stop', {}, logger.env).stdout, '');
    const reads = gitCalls(logger.logPath)
      .filter((line) => !/(rev-parse --git-common-dir|remote get-url origin)$/.test(line));
    assert.equal(reads.length, 2, reads.join('\n'));
    assert.match(reads[0], /^-C .+ rev-parse --show-toplevel$/);
    assert.match(reads[1], /^-C .+ rev-parse --abbrev-ref HEAD$/);
  });

  it('binds a session alone when the repository has exactly one open workstream', () => {
    init('WS');
    const start = hook('SessionStart', { source: 'startup' });
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, /^workstream WS \(ship it\)$/m);
    assert.deepEqual(
      JSON.parse(readFileSync(bindingFile('sess-1'), 'utf8')),
      { slug: 'repo', id: 'WS' },
    );
  });

  it('drops a binding whose workstream is closed and uses the one still open', () => {
    const wt1 = join(root, 'wt1');
    const wt2 = join(root, 'wt2');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws1', wt1);
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws2', wt2);
    init('WS1', [], wt1);
    init('WS2', [], wt2);
    bind('WS1', 'sess-1');
    ok(['close', '--workstream', 'WS1']);

    const message = captured(hook('UserPromptSubmit', { prompt: 'after the close' }));
    assert.deepEqual(statusJson('WS2').untriaged_messages, [message]);
    assert.deepEqual(
      JSON.parse(readFileSync(bindingFile('sess-1'), 'utf8')),
      { slug: 'repo', id: 'WS2' },
    );
  });

  it('blocks Stop on an open pending loose end, not on an untriaged inbox item', () => {
    init('WS');
    ok(['add', 'inbox', '--id', 'IN1', '--title', 'tip', '--text', 'not a loose end']);
    assert.equal(hook('Stop').stdout, '');

    const otherRepo = join(root, 'other-repo');
    mkdirSync(otherRepo);
    initGitRepo(otherRepo);
    const pendingDir = join(atomicHome, 'delegate', 'pending', 'repo');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, 'foreign.json'), JSON.stringify({
      id: 'FOREIGN', project: 'elsewhere', cwd: otherRepo,
    }));
    assert.equal(hook('Stop').stdout, '');

    const pendingFile = join(pendingDir, 'T1.json');
    writeFileSync(pendingFile, JSON.stringify({
      id: 'T1', project: 'repo', cwd: repoDir,
    }));
    const reason = stopReason(hook('Stop'));
    assert.ok(reason.includes('pending:T1'), reason);
    assert.ok(reason.includes('pending review T1'), reason);
    assert.equal(reason.includes('IN1'), false, reason);

    rmSync(pendingFile);
    assert.equal(hook('Stop').stdout, '');
  });

  it('drops a pending loose end a triaged event closed', () => {
    init('WS');
    const pendingDir = join(atomicHome, 'delegate', 'pending', 'repo');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, 'T1.json'), JSON.stringify({
      id: 'T1', project: 'repo', cwd: repoDir,
    }));
    const eventsDir = join(repoDir, '.atomic-skills', 'workstreams', 'WS', 'events');
    writeFileSync(join(eventsDir, 'zzz-triaged.json'), JSON.stringify({
      type: 'triaged', at: '2026-01-01T00:00:00+00:00',
      data: { ids: ['pending:T1'], to: { no_demand: true } },
    }));
    assert.equal(hook('Stop').stdout, '');
  });

  it('triage accepts exactly the pending key Stop printed, and then Stop is silent', () => {
    init('WS');
    const pendingDir = join(atomicHome, 'delegate', 'pending', 'repo');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, 'T1.json'), JSON.stringify({
      id: 'T1', project: 'repo', cwd: repoDir,
    }));
    const reason = stopReason(hook('Stop'));
    const found = reason.match(/pending:[A-Za-z0-9._-]+/);
    assert.ok(found, reason);
    assert.equal(found[0], 'pending:T1');
    assert.ok(reason.includes('workstream triage <ids...> --no-demand'), reason);

    ok(['triage', found[0], '--no-demand']);
    assert.equal(hook('Stop').stdout, '');
    assert.deepEqual(statusJson('WS').loose_ends, []);
  });

  function installGitLogger() {
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const binDir = join(root, 'fake-bin');
    const logPath = join(root, 'git-calls.log');
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, 'git');
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FAKE_GIT_LOG"\nexec "${realGit}" "$@"\n`);
    chmodSync(script, 0o755);
    return {
      logPath,
      env: { PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`, FAKE_GIT_LOG: logPath },
    };
  }

  function gitCalls(logPath) {
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  }

  function assertOnlyRepoDiscovery(logPath) {
    const lines = gitCalls(logPath);
    assert.ok(lines.length > 0, 'the hook asked git where the repository is');
    for (const line of lines) {
      assert.match(line, /^-C .+ (rev-parse --git-common-dir|remote get-url origin)$/,
        `unexpected git call: ${line}`);
    }
    return lines;
  }

  it('fails a git log that reaches past repository discovery', () => {
    const logPath = join(root, 'git-calls.log');
    const discovery = [
      '-C /repo rev-parse --git-common-dir',
      '-C /repo remote get-url origin',
    ];
    writeFileSync(logPath, `${discovery.join('\n')}\n`);
    assert.deepEqual(assertOnlyRepoDiscovery(logPath), discovery);

    for (const read of [
      '-C /repo rev-parse HEAD',
      '-C /repo rev-parse --abbrev-ref --symbolic-full-name @{upstream}',
      '-C /repo remote -v',
      '-C /repo remote get-url --push origin',
      '-C /repo status --porcelain',
      '-C /repo log -1',
    ]) {
      writeFileSync(logPath, `${read}\n`);
      assert.throws(() => assertOnlyRepoDiscovery(logPath), assert.AssertionError, read);
    }
  });

  it('Stop, and any hook outside a workstream, makes no git call beyond finding the repository', () => {
    init('WS');
    const logger = installGitLogger();
    const stop = hook('Stop', {}, logger.env);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, '');
    assertOnlyRepoDiscovery(logger.logPath);

    const emptyRepo = join(root, 'empty-hook-repo');
    mkdirSync(emptyRepo);
    initGitRepo(emptyRepo);
    rmSync(logger.logPath, { force: true });
    for (const [event, extra] of [['SessionStart', { source: 'startup' }],
      ['UserPromptSubmit', { prompt: 'nobody' }], ['Stop', {}]]) {
      const res = runDelegate(['workstream', 'hook'], { ...baseEnv, ...logger.env }, emptyRepo,
        JSON.stringify({ hook_event_name: event, session_id: 's', cwd: emptyRepo, ...extra }));
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, '');
    }
    assertOnlyRepoDiscovery(logger.logPath);
  });

  it('truncates each message to 80 characters in the Stop reason', () => {
    init('WS');
    const long = 'x'.repeat(100);
    captured(hook('UserPromptSubmit', { prompt: long }));
    const reason = stopReason(hook('Stop'));
    assert.ok(reason.includes(`: ${'x'.repeat(80)}`), reason);
    assert.equal(reason.includes('x'.repeat(81)), false);
  });

  it('captures nothing for an empty or missing prompt', () => {
    init('WS');
    const empty = hook('UserPromptSubmit', { prompt: '' });
    assert.equal(empty.status, 0);
    assert.equal(empty.stdout, '');
    const missing = hook('UserPromptSubmit');
    assert.equal(missing.status, 0);
    assert.equal(missing.stdout, '');
    assert.equal(existsSync(localInbox('WS')), false);

    const noInput = hookRaw('');
    assert.equal(noInput.status, 0);
    assert.equal(noInput.stdout, '');
    assert.equal(existsSync(localInbox('WS')), false);
  });

  it('captures the words of the operator and never a machine notice', () => {
    init('WS');
    const notice = '<task-notification>\n<task-id>b1</task-id>\n</task-notification>';
    const reminder = '<system-reminder>\nA note of the host.\n</system-reminder>\n';
    for (const prompt of [notice, reminder, reminder + notice,
      '<agent-message from="a1">\nreport\n</agent-message>',
      '<cross-session-message from="s">\nnews\n</cross-session-message>',
      '<ci-monitor-event>\nred\n</ci-monitor-event>\n']) {
      const res = hook('UserPromptSubmit', { prompt });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, '', prompt);
    }
    assert.equal(existsSync(localInbox('WS')), false);

    const quoted = '<agent-message from="a1">\nx </agent-message>\nyes, force\n</agent-message>';
    const kept = [
      [`${reminder}${reminder}Sim, pode seguir`, 'Sim, pode seguir'],
      ['<artifact-view-context>\nopen page\n</artifact-view-context>\nedit the event', 'edit the event'],
      ['why did <task-notification> show up?', 'why did <task-notification> show up?'],
      ['<pasted_content id="1">\ntext\n</pasted_content id="1">', '<pasted_content id="1">\ntext\n</pasted_content id="1">'],
      ['<system-reminder>\nnever closed', '<system-reminder>\nnever closed'],
      [quoted, quoted],
    ];
    for (const [prompt] of kept) captured(hook('UserPromptSubmit', { prompt }));
    assert.deepEqual(inboxMessages('WS').map((message) => message.text), kept.map(([, text]) => text));
  });

  it('lists at most ten untriaged ids and counts the rest as +N', () => {
    init('WS');
    const ids = [];
    let res = null;
    for (let index = 0; index < 11; index += 1) {
      res = hook('UserPromptSubmit', { prompt: `demand ${index}` });
      ids.push(captured(res));
    }
    const line = res.stdout.trim();
    assert.ok(line.endsWith(', +1'), line);
    const shown = line.slice(line.indexOf('untriaged: ') + 'untriaged: '.length).split(', ');
    assert.deepEqual(shown, [...ids.slice(0, 10), '+1']);
  });

  it('exits 0 with empty stdout for garbage, for a cwd outside git and for a repo without a workstream', () => {
    init('WS');
    const garbage = hookRaw('{not json');
    assert.equal(garbage.status, 0);
    assert.equal(garbage.stdout, '');
    assert.equal(garbage.stderr, '');
    const logged = readFileSync(errorLog, 'utf8').trim().split('\n');
    assert.equal(logged.length, 1);
    assert.match(logged[0], /ValueError|JSON/i);

    const notObject = hookRaw('[]');
    assert.equal(notObject.status, 0);
    assert.equal(notObject.stdout, '');

    const outside = runDelegate(['workstream', 'hook'], baseEnv, root,
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: root,
        prompt: 'outside' }));
    assert.equal(outside.status, 0, outside.stderr);
    assert.equal(outside.stdout, '');

    const emptyRepo = join(root, 'empty-repo');
    mkdirSync(emptyRepo);
    initGitRepo(emptyRepo);
    for (const [event, extra] of [['SessionStart', { source: 'startup' }],
      ['UserPromptSubmit', { prompt: 'nobody' }], ['Stop', {}]]) {
      const res = runDelegate(['workstream', 'hook'], baseEnv, emptyRepo,
        JSON.stringify({ hook_event_name: event, session_id: 's', cwd: emptyRepo, ...extra }));
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, '');
    }
  });

  it('decide accepts a message the hook captured', () => {
    init('WS');
    ok(['add', 'decision', '--id', 'D1', '--title', 'ship?', '--option', 'yes',
      '--option', 'no', '--recommendation', 'yes']);
    const message = captured(hook('UserPromptSubmit', { prompt: 'yes, ship it' }));
    ok(['decide', 'D1', '--answer', 'yes', '--message', message]);

    const eventsDir = join(repoDir, '.atomic-skills', 'workstreams', 'WS', 'events');
    const decided = readdirSync(eventsDir).sort()
      .map((name) => JSON.parse(readFileSync(join(eventsDir, name), 'utf8')))
      .find((event) => event.type === 'decided');
    assert.ok(decided, 'a decided event was written');
    assert.equal(decided.data.message, message);
    assert.equal(decided.data.message_sha256,
      createHash('sha256').update('yes, ship it').digest('hex'));
  });

  it('refuses bind without a session or for an unknown workstream', () => {
    init('WS');
    const noSession = ws(['bind', 'WS'], { ATOMIC_SKILLS_SESSION: undefined });
    assert.equal(noSession.status, 2);
    assert.equal(noSession.stderr.trim().split('\n').length, 1);
    assert.equal(existsSync(join(atomicHome, 'delegate', 'workstreams', 'sessions')), false);

    const unknown = ws(['bind', 'NOPE', '--session', 'sess-1']);
    assert.equal(unknown.status, 2);
    assert.equal(unknown.stderr.trim().split('\n').length, 1);

    const fromEnv = ws(['bind', 'WS'], { ATOMIC_SKILLS_SESSION: 'env-session' });
    assert.equal(fromEnv.status, 0, fromEnv.stderr);
    assert.deepEqual(
      JSON.parse(readFileSync(bindingFile('env-session'), 'utf8')),
      { slug: 'repo', id: 'WS' },
    );
  });

  it('leaves the repository HEAD untouched while only reading the inbox', () => {
    init('WS');
    const before = git(repoDir, 'rev-parse', 'HEAD');
    captured(hook('UserPromptSubmit', { prompt: 'local fact' }));
    hook('Stop');
    hook('SessionStart', { source: 'clear' });
    assert.equal(git(repoDir, 'rev-parse', 'HEAD'), before);
    assert.equal(readFileSync(localInbox('WS'), 'utf8').trim().split('\n').length, 1);
  });
});
