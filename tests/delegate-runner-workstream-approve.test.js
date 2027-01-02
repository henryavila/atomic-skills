import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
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
import { tmpdir } from 'node:os';
import {
  approveWorkstreamRoute,
  captureWorkstreamMessage,
  git,
  initGitRepo,
  makeFakeBin,
  readLogRecords,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

const REVIEWED = 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n';

describe('delegate.py workstream approve and the route it covers', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let fakeBin;
  let cardPath;
  let reviewCardPath;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-approve-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude']);
    fakeBin = fakes.binDir;
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# card C1\nDo the work.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath,
      '# Review\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n');

    baseEnv = {
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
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

  function init(id = 'WS') {
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', repoDir, '--integration-ref', 'main']);
  }

  function addCard(id, branch, worktree, extra = []) {
    return ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', branch, '--worktree', worktree,
      '--card', cardPath, '--review-card', reviewCardPath, ...extra]);
  }

  function capture(text = 'go ahead', session = 's1') {
    return captureWorkstreamMessage(baseEnv, repoDir, text, session);
  }

  function eventsDir(id = 'WS') {
    return join(repoDir, '.atomic-skills', 'workstreams', id, 'events');
  }

  function localDir(id = 'WS') {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id);
  }

  function writeInbox(id, messages) {
    mkdirSync(localDir(id), { recursive: true });
    writeFileSync(join(localDir(id), 'inbox.jsonl'),
      `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`);
  }

  function writeRawEvent(id, name, payload) {
    mkdirSync(eventsDir(id), { recursive: true });
    writeFileSync(join(eventsDir(id), name), JSON.stringify(payload));
  }

  function events(id = 'WS') {
    if (!existsSync(eventsDir(id))) return [];
    return readdirSync(eventsDir(id)).sort().map((name) => ({
      name,
      event: JSON.parse(readFileSync(join(eventsDir(id), name), 'utf8')),
    }));
  }

  function ofType(type, id = 'WS') {
    return events(id).filter((entry) => entry.event.type === type);
  }

  function statusJson(id = 'WS') {
    return JSON.parse(ok(['status', '--workstream', id, '--json']).stdout);
  }

  function nextJson(id = 'WS') {
    return JSON.parse(ok(['next', '--workstream', id, '--json']).stdout);
  }

  function logFile() {
    return join(atomicHome, 'delegate', 'runs.jsonl');
  }

  function steps(configs) {
    const dir = mkdtempSync(join(root, 'seq-'));
    configs.forEach((cfg, index) => writeFileSync(join(dir, `step_${index}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: dir };
  }

  it('approves one captured message and refuses an unknown message, profile or claude review', () => {
    init();
    const message = capture('the route is fine');
    const sha = createHash('sha256').update(message.text).digest('hex');
    const head = git(repoDir, 'rev-parse', 'HEAD');

    for (const args of [
      ['--message', 'm-unknown', '--route', 'flash', '--review-route', 'codex-review'],
      ['--message', message.id, '--route', 'nope', '--review-route', 'codex-review'],
      ['--message', message.id, '--route', 'flash', '--review-route', 'claude-review'],
      ['--message', message.id, '--route', 'muse', '--review-route', 'codex-review'],
      ['--message', message.id, '--route', 'flash', '--review-route', 'codex-review,muse-review'],
      ['--message', message.id, '--route', 'flash', '--review-route', 'claude-review,claude-haiku-review',
        '--allow-claude-review'],
    ]) {
      const refused = ws(['approve', ...args]);
      assert.equal(refused.status, 2, refused.stderr);
      assert.equal(git(repoDir, 'rev-parse', 'HEAD'), head, 'a refusal commits nothing');
      assert.deepEqual(ofType('approved'), []);
    }
    assert.match(ok(['status']).stdout, /^route: not approved$/m);
    assert.equal(statusJson().approval, null);

    ok(['approve', '--message', message.id, '--route', 'flash',
      '--review-route', 'codex-review']);

    const approved = ofType('approved');
    assert.equal(approved.length, 1);
    assert.deepEqual(approved[0].event.data, {
      route: ['flash'],
      review_route: ['codex-review'],
      allow_claude_review: false,
      allow_muse: false,
      message: { id: message.id, sha256: sha },
    });
    const triaged = ofType('triaged');
    assert.equal(triaged.length, 1);
    assert.deepEqual(triaged[0].event.data.ids, [message.id]);
    const committed = git(repoDir, 'show', '--name-only', '--format=', 'HEAD')
      .split('\n').filter(Boolean);
    assert.ok(committed.includes(`.atomic-skills/workstreams/WS/events/${approved[0].name}`));
    assert.ok(committed.includes(`.atomic-skills/workstreams/WS/events/${triaged[0].name}`),
      'the approval and the triage are one commit');

    const text = ok(['status']).stdout;
    assert.match(text, /^route: flash; review route: codex-review/m);
    assert.deepEqual(statusJson().approval, approved[0].event.data);
  });

  it('stores the message text only when the policy says so', () => {
    init('WS2');
    writeRawEvent('WS2', '20990101T000000000001Z-00000001.json', {
      id: '00000001', at: '2099-01-01T00:00:00+00:00', machine: 'm', session: null,
      type: 'workstream_created',
      data: { goal: 'g', done_when: 'd', integration_ref: 'main',
        policy: { max_parallel: 2, push: 'manual', store_messages: true } },
    });
    writeInbox('WS2', [
      { id: 'm2', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'keep me' },
    ]);
    ok(['approve', '--message', 'm2', '--route', 'flash',
      '--review-route', 'codex-review', '--workstream', 'WS2']);
    const approved = ofType('approved', 'WS2')[0].event.data;
    assert.equal(approved.text, 'keep me');
    assert.deepEqual(approved.message, {
      id: 'm2', sha256: createHash('sha256').update('keep me').digest('hex'),
    });
  });

  it('replaces an earlier approval and shows the latest routes', () => {
    init();
    const first = capture('use the first route');
    const second = capture('use the second route');
    ok(['approve', '--message', first.id, '--route', 'flash',
      '--review-route', 'codex-review']);
    const reused = ws(['approve', '--message', first.id, '--route', 'codex',
      '--review-route', 'agy-review', '--allow-claude-review']);
    assert.equal(reused.status, 2, reused.stderr);
    assert.equal(ofType('approved').length, 1);

    ok(['approve', '--message', second.id, '--route', 'codex',
      '--review-route', 'agy-review', '--allow-claude-review']);

    assert.equal(ofType('approved').length, 2);
    const latest = ofType('approved').at(-1).event.data;
    assert.deepEqual(latest.route, ['codex']);
    assert.deepEqual(latest.review_route, ['agy-review']);
    assert.equal(latest.allow_claude_review, true);
    const text = ok(['status']).stdout;
    assert.match(text, /^route: codex; review route: agy-review/m);
    assert.deepEqual(statusJson().approval.route, ['codex']);
  });

  it('asks the operator to approve the route before next offers the run', () => {
    init();
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));

    const before = nextJson();
    assert.equal(before.action.actor, 'operator');
    assert.equal(before.action.kind, 'approve_route');
    assert.match(before.action.text, /^approve the route: /);
    assert.match(before.action.text, /flash/);
    assert.match(before.action.text, /codex-review/);
    assert.equal(before.action.command, null);
    assert.match(ok(['next']).stdout, /^action: approve_route C1: approve the route: /m);

    const message = capture('approved');
    ok(['approve', '--message', message.id, '--route', 'flash',
      '--review-route', 'codex-review']);

    const after = nextJson();
    assert.equal(after.action.item, 'C1');
    assert.equal(after.action.kind, 'pipeline');
    assert.match(after.action.command, /pipeline --workstream WS --item C1$/);
    assert.doesNotMatch(after.action.command, /--confirmed/,
      'the approval supplies the confirmation');
    assert.doesNotMatch(after.action.command, /--allow-claude-review/,
      'the approval supplies the Claude review');
  });

  it('refuses a card outside the approval and runs a covered one without --confirmed', () => {
    init();
    const worktree = join(root, 'wt-c1');
    addCard('C1', 'feat/c1', worktree);
    const msg1 = capture('approve the card 1');
    const msg2 = capture('approve the card 2');
    const msg3 = capture('approve the card 3');

    ok(['approve', '--message', msg1.id, '--route', 'codex',
      '--review-route', 'codex-review']);
    const wrongRoute = pipeline(['--workstream', 'WS', '--item', 'C1']);
    assert.equal(wrongRoute.status, 2, wrongRoute.stderr);
    assert.match(wrongRoute.stderr, /not covered by the approved route/);
    assert.match(wrongRoute.stderr, /^action: /m, 'the refusal prints next');
    assert.equal(existsSync(worktree), false);
    assert.equal(existsSync(logFile()), false);

    ok(['approve', '--message', msg2.id, '--route', 'flash',
      '--review-route', 'agy-review']);
    const wrongReviewer = pipeline(['--workstream', 'WS', '--item', 'C1']);
    assert.equal(wrongReviewer.status, 2, wrongReviewer.stderr);
    assert.match(wrongReviewer.stderr, /not covered by the approved route/);
    assert.equal(existsSync(worktree), false);
    assert.equal(existsSync(logFile()), false);

    ok(['approve', '--message', msg3.id, '--route', 'flash',
      '--review-route', 'codex-review']);
    const covered = pipeline(['--workstream', 'WS', '--item', 'C1'],
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(covered.status, 0, covered.stderr);
    assert.equal(existsSync(join(worktree, 'feature.txt')), true);
    const record = readLogRecords(atomicHome)
      .filter((value) => value.kind === 'pipeline' && value.id === 'C1').at(-1);
    assert.equal(record.outcome, 'reviewed');
  });

  it('runs a claude-review route the operator allowed in the approval', () => {
    init();
    const worktree = join(root, 'wt-claude');
    addCard('C-claude', 'feat/claude', worktree, ['--review-route', 'claude-review']);
    const message = capture('allow the Claude review');

    ok(['approve', '--message', message.id, '--route', 'flash',
      '--review-route', 'claude-review', '--allow-claude-review']);
    const res = pipeline(['--workstream', 'WS', '--item', 'C-claude'],
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(res.status, 0, res.stderr);

    const record = readLogRecords(atomicHome)
      .filter((value) => value.kind === 'pipeline' && value.id === 'C-claude').at(-1);
    assert.equal(record.outcome, 'reviewed');
    assert.equal(record.reviewer_profile, 'claude-review');
    assert.equal(record.fallback_reviewer, true);
  });

  it('refuses a claude-review route whose approval lacks the allowance', () => {
    init();
    const worktree = join(root, 'wt-claude-no');
    addCard('C-no-claude', 'feat/no-claude', worktree, ['--review-route', 'claude-review']);
    writeRawEvent('WS', '20990101T000000000001Z-approved.json', {
      id: '00000001', at: '2099-01-01T00:00:00+00:00', machine: 'm', session: null,
      type: 'approved',
      data: {
        route: ['flash'], review_route: ['claude-review'],
        allow_claude_review: false,
        message: { id: 'm-forged', sha256: 'not-a-real-digest' },
      },
    });

    const res = pipeline(['--workstream', 'WS', '--item', 'C-no-claude'], steps([]));
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /claude-review needs --allow-claude-review/);
    assert.equal(existsSync(logFile()), false);
  });

  function review(extra = [], env = {}) {
    return runDelegate(['review', '--kind', 'code', '--id', 'RV1', '--cwd', repoDir,
      '--diff-range', 'HEAD~1...HEAD', '--author-family', 'anthropic',
      '--out', join(root, 'out'), ...extra], { ...baseEnv, ...env }, repoDir);
  }
  const reviewRuns = () => (existsSync(join(atomicHome, 'delegate', 'runs.jsonl'))
    ? readLogRecords(atomicHome).filter((rec) => rec.kind === 'run') : []);
  const approveReviews = (reviewRoute, options = {}, id = 'WS') => {
    const res = approveWorkstreamRoute({ ...baseEnv, ATOMIC_SKILLS_WORKSTREAM: id }, repoDir,
      capture('yes'), { reviewRoute, workstream: id, ...options });
    assert.equal(res.status, 0, res.stderr);
  };

  it('reviews inside a workstream with the yes already given, on the approved route', () => {
    init();
    approveReviews(['codex-review']);
    const res = review(['--workstream', 'WS']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.route, ['codex-review']);
    assert.equal(out.workstream, 'WS');
    assert.equal(readLogRecords(atomicHome).at(-1).workstream, 'WS');
  });

  it('refuses a reviewer outside the approval before launching anything, even with --confirmed', () => {
    init();
    approveReviews(['codex-review']);
    for (const extra of [[], ['--confirmed']]) {
      const res = review(['--workstream', 'WS', '--review-route', 'codex-review,agy-review', ...extra]);
      assert.equal(res.status, 2, res.stdout);
      assert.match(res.stderr, /agy-review/);
    }
    // A reviewer of the author family never runs, so it needs no approval.
    const family = review(['--workstream', 'WS', '--review-route', 'agy-sonnet-review,codex-review']);
    assert.equal(family.status, 0, family.stderr);
    assert.deepEqual(reviewRuns().map((rec) => rec.executor), ['codex']);
  });

  it('follows the latest approval when it is narrower than the first', () => {
    init();
    approveReviews(['codex-review', 'agy-review']);
    approveReviews(['agy-review']);
    const res = review(['--workstream', 'WS', '--review-route', 'codex-review']);
    assert.equal(res.status, 2, res.stdout);
    assert.match(res.stderr, /codex-review/);
    assert.equal(reviewRuns().length, 0);
  });

  it('refuses a workstream that is unknown, closed or has no approval', () => {
    init();
    const none = review(['--workstream', 'WS', '--review-route', 'codex-review']);
    assert.equal(none.status, 2, none.stdout);
    assert.match(none.stderr, /no approved route/);
    const unknown = review(['--workstream', 'NOPE', '--review-route', 'codex-review']);
    assert.equal(unknown.status, 2, unknown.stdout);
    approveReviews(['codex-review']);
    ok(['close', '--workstream', 'WS']);
    const closed = review(['--workstream', 'WS']);
    assert.equal(closed.status, 2, closed.stdout);
    assert.match(closed.stderr, /closed/);
    assert.equal(reviewRuns().length, 0);
  });

  it('takes the yes to the cheap reviewer from the approval only', () => {
    init();
    approveReviews(['codex-review']);
    const flag = review(['--workstream', 'WS', '--allow-claude-review']);
    assert.equal(flag.status, 2, flag.stdout);
    assert.match(flag.stderr, /--allow-claude-review/);
    const grant = runDelegate(['cheap-review', 'allow', '--scope', 's1', '--reason', 'yes'], baseEnv, repoDir);
    assert.equal(grant.status, 0, grant.stderr);
    const granted = review(['--workstream', 'WS', '--cheap-review-grant', 's1']);
    assert.equal(granted.status, 2, granted.stdout);
    assert.match(granted.stderr, /--cheap-review-grant cannot be given with --workstream/);
    approveReviews(['claude-review'], { allowClaudeReview: true });
    const res = review(['--workstream', 'WS', '--author-family', 'openai']);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).reviewers, ['claude-review']);
  });

  it('shows with --show-route whether the approval covers the route', () => {
    init();
    approveReviews(['codex-review']);
    const covered = JSON.parse(review(['--workstream', 'WS', '--show-route']).stdout);
    assert.deepEqual(covered.approval, { workstream: 'WS', covered: true, reason: '' });
    const res = review(['--workstream', 'WS', '--review-route', 'agy-review', '--show-route']);
    assert.equal(res.status, 0, res.stderr);
    const outside = JSON.parse(res.stdout).approval;
    assert.equal(outside.covered, false);
    assert.match(outside.reason, /agy-review/);
    assert.equal(reviewRuns().length, 0);
  });

  it('lists the findings of a review only in the workstream it was asked for', () => {
    const other = join(root, 'other');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/other', other);
    init();
    approveReviews(['codex-review']);
    ok(['init', 'WS2', '--goal', 'other', '--done-when', 'x', '--plan-review', 'off', '--home', other,
      '--integration-ref', 'main'], {}, other);
    const found = 'F01 | README.md:1 | origin=diff | dup=none | card=none | kind=behaviour '
      + '| reach=normal | proof=shown | broken | ran it\nRAN | x | exit 1\nFINDINGS 1\n';
    const res = review(['--workstream', 'WS'], { FAKE_STDOUT: found, FAKE_LAST_MESSAGE: found });
    assert.equal(res.status, 0, res.stderr);
    const keys = (id) => JSON.parse(ok(['status', '--workstream', id, '--json']).stdout)
      .loose_ends.map((loose) => loose.key);
    assert.deepEqual(keys('WS'), ['finding:RV1:F01']);
    assert.deepEqual(keys('WS2'), []);
  });
});
