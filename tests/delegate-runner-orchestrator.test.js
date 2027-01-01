import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { setTimeout as tick } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  git, initGitRepo, makeFakeBin, readLogRecords, runDelegate, runDelegateAsync,
} from './helpers/delegate-runner-kit.js';

// The route `orchestrator`: the session's own model writes and commits the
// code, and the pipeline checks the scope, runs the gate and asks a reviewer of
// another family. A major leaves one fix to the orchestrator, reviewed once.

const CLEAN = 'RAN | node --test | exit 0\nFINDINGS 0\n';
const MAJOR = 'F01 | work.txt:1 | origin=diff | dup=none | card=none | kind=behaviour | reach=normal | proof=shown | the flag is ignored | ran it';
const MEDIUM = 'F02 | work.txt:2 | origin=diff | dup=none | card=none | kind=upkeep | reach=- | proof=shown | a duplicated helper | work.txt:2';
const WITH_MAJOR = `${MAJOR}\n${MEDIUM}\nRAN | node --test | exit 1\nFINDINGS 2\n`;
const FIXED = 'MAJOR F01 fixed | the flag is read now\nRAN | node --test | exit 0\nFINDINGS 0\n';
const STILL_OPEN = 'MAJOR F01 open | still ignored\nRAN | node --test | exit 1\nFINDINGS 0\n';
const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };

describe('delegate.py route orchestrator', () => {
  let root;
  let atomic;
  let repoDir;
  let tree;
  let card;
  let reviewCard;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-orch-')));
    atomic = join(root, 'atomic');
    repoDir = join(root, 'repo');
    tree = join(root, 'tree');
    for (const dir of [atomic, repoDir, join(root, 'home'), join(root, 'scratch')]) mkdirSync(dir);
    initGitRepo(repoDir);
    const { binDir } = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude']);
    card = join(root, 'card.md');
    reviewCard = join(root, 'review.md');
    writeFileSync(card, '# Card C1\nDo the work.\n');
    writeFileSync(reviewCard, '# Review\nReview `git diff {{DIFF_RANGE}}`.\n');
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'home'), ATOMIC_SKILLS_HOME: atomic, TMPDIR: join(root, 'scratch'),
      DELEGATE_NO_FALLBACK_PATHS: '1', DELEGATE_PEAK_WINDOWS: '', DELEGATE_GH: join(root, 'no-gh'),
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com',
      FAKE_STDOUT: CLEAN, FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const says = (text) => ({ FAKE_STDOUT: text, FAKE_LAST_MESSAGE: text });
  const run = (args, env = {}, cwd = repoDir) => runDelegate(args, { ...baseEnv, ...env }, cwd);
  const records = (kind) => (existsSync(join(atomic, 'delegate', 'runs.jsonl'))
    ? readLogRecords(atomic).filter((r) => r.kind === kind) : []);
  function ok(args, env = {}) {
    const res = run(args, env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }
  function config(value) {
    mkdirSync(join(atomic, 'delegate'), { recursive: true });
    writeFileSync(join(atomic, 'delegate', 'config.json'), JSON.stringify(value));
  }
  function commit(dir, name, text = `${name}\n`) {
    writeFileSync(join(dir, name), text);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', `add ${name}`);
    return git(dir, 'rev-parse', 'HEAD');
  }
  /** A worktree on its own branch with one commit of work; returns the start. */
  function work() {
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/c1', tree);
    const base = git(tree, 'rev-parse', 'HEAD');
    commit(tree, 'work.txt');
    return base;
  }
  const pipelineArgs = (base, extra = []) => ['pipeline', '--id', 'C1', '--task', 'own work',
    '--role', 'implement', '--cwd', tree, '--card', card, '--review-card', reviewCard,
    '--route', 'orchestrator', '--review-route', 'codex-review', '--gate', 'test -f work.txt',
    '--out', join(root, 'out'), '--confirmed', ...(base ? ['--base', base] : []), ...extra];
  const fixDone = (env = {}, extra = []) => run(['pipeline', '--fix-done', '--id', 'C1', ...extra], env);

  describe('the route', () => {
    it('is accepted alone in the config and shown with its model and reviewers', () => {
      config({ executor_routes: { implement: ['orchestrator'] },
        review_routes: { anthropic: ['codex-review', 'agy-review'] } });
      const res = ok(['route', '--role', 'implement']);
      assert.match(res.stdout, /^route: orchestrator \[user\]$/m);
      assert.match(res.stdout, /^executor: Claude, the model of this session, writes the code$/m);
      assert.match(res.stdout, /^review route after orchestrator \(anthropic\): codex-review,agy-review$/m);
      assert.deepEqual(JSON.parse(ok(['route', '--role', 'implement', '--json']).stdout).route, ['orchestrator']);
    });

    it('says which key is missing when no reviewer can read the work', () => {
      config({ executor_routes: { implement: ['orchestrator'] } });
      assert.match(ok(['route', '--role', 'implement']).stdout, /set review_routes\.anthropic/);
      const args = pipelineArgs(work());
      args.splice(args.indexOf('--review-route'), 2);
      const res = run(args);
      assert.equal(res.status, 2, res.stdout);
      assert.match(res.stderr, /review_routes\.anthropic/);
      const same = run(args.concat(['--review-route', 'agy-sonnet-review']));
      assert.equal(same.status, 2);
      assert.match(same.stderr, /every reviewer of the route is anthropic too/);
    });

    it('warns when every reviewer of its work is out of quota', () => {
      config({ executor_routes: { implement: ['orchestrator'] },
        review_routes: { anthropic: ['codex-review'] } });
      run(pipelineArgs(work()), LIMIT);
      assert.match(ok(['route', '--role', 'implement']).stdout,
        /warning: orchestrator: .*cooling.*review waits as review_pending/);
    });

    it('is refused beside another profile, as a reviewer and as a run profile', () => {
      config({ executor_routes: { implement: ['orchestrator', 'flash'] } });
      assert.match(run(['config', 'check']).stderr, /"orchestrator" goes alone in a route/);
      config({ review_routes: { openai: ['orchestrator'] } });
      assert.match(run(['config', 'check']).stderr, /unknown profile "orchestrator"/);
      config({});
      const mixed = pipelineArgs(work()).map((v) => (v === 'orchestrator' ? 'orchestrator,flash' : v));
      assert.match(run(mixed).stderr, /goes alone in a route/);
      assert.notEqual(run(['run', '--profile', 'orchestrator', '--id', 'X', '--task', 't', '--role',
        'implement', '--card', card, '--cwd', tree, '--confirmed']).status, 0);
    });
  });

  describe('the pipeline', () => {
    it('runs the gate and the review over the commits that are already there', () => {
      const base = work();
      const head = git(tree, 'rev-parse', 'HEAD');
      const res = ok(pipelineArgs(base));
      assert.match(res.stdout, /orchestrator_committed/);
      const [reviewed] = records('run');
      assert.equal(records('run').length, 1);
      assert.equal(reviewed.role, 'review');
      assert.equal(reviewed.author_family, 'anthropic');
      assert.match(readFileSync(reviewed.prompt, 'utf8'), /work\.txt/);
      const [pipe] = records('pipeline');
      assert.equal(pipe.executor_profile, 'orchestrator');
      assert.equal(pipe.outcome, 'reviewed');
      assert.deepEqual([pipe.base, pipe.head], [base, head]);
      assert.equal(records('verdict')[0].delivered, 'yes');
    });

    it('refuses work that is not committed, has no start or changed nothing', () => {
      const base = work();
      const head = git(tree, 'rev-parse', 'HEAD');
      const refused = (args, why) => {
        const res = run(args);
        assert.equal(res.status, 2, res.stdout);
        assert.match(res.stderr, why);
      };
      refused(pipelineArgs(null), /needs --base/);
      refused(pipelineArgs(head), /no commit after/);
      refused(pipelineArgs('nothing-here'), /is not a commit/);
      refused(pipelineArgs(commit(repoDir, 'elsewhere.txt')), /is not a commit the work/);
      refused(pipelineArgs(base).map((v) => (v === 'orchestrator' ? 'flash' : v)), /--base goes with/);
      writeFileSync(join(tree, 'loose.txt'), 'x\n');
      refused(pipelineArgs(base), /uncommitted changes/);
      assert.deepEqual(records('pipeline'), []);
    });

    it('ends at the scope check or at a red gate without a review', () => {
      const base = work();
      assert.equal(run(pipelineArgs(base, ['--forbidden-path', 'work.txt'])).status, 1);
      assert.equal(run(pipelineArgs(base, ['--gate-retries', '0'])
        .map((v) => (v === 'test -f work.txt' ? 'false' : v))).status, 1);
      assert.equal(run(pipelineArgs(base)
        .map((v) => (v === 'test -f work.txt' ? 'git commit -q --allow-empty -m moved' : v))).status, 1);
      assert.deepEqual(records('pipeline').map((r) => r.outcome),
        ['scope_violation', 'gate_failed', 'gate_failed']);
      assert.match(records('pipeline')[2].error, /HEAD moved/);
      assert.deepEqual(records('run'), []);
    });

    it('keeps the review when the author commits the next work meanwhile', async () => {
      const base = work();
      const head = git(tree, 'rev-parse', 'HEAD');
      const [ready, go] = [join(root, 'ready'), join(root, 'go')];
      const running = runDelegateAsync(pipelineArgs(base), { ...baseEnv, FAKE_READY_FILE: ready,
        FAKE_WAIT_FILE: go, FAKE_WAIT_TIMEOUT: '60' }, repoDir);
      while (!existsSync(ready) && running.child.exitCode === null) await tick(20);
      commit(tree, 'next.txt');
      writeFileSync(go, '');
      const res = await running.done;
      assert.equal(res.status, 0, res.stderr);
      assert.equal(records('pipeline')[0].head, head);
      assert.equal(git(repoDir, 'worktree', 'list').split('\n').length, 2);
    });
  });

  describe('the one fix', () => {
    it('waits for the orchestrator, then reviews only the fix, once', () => {
      const base = work();
      const reviewed = git(tree, 'rev-parse', 'HEAD');
      const first = run(pipelineArgs(base), says(WITH_MAJOR));
      assert.equal(first.status, 1, first.stderr);
      assert.match(first.stdout, /pipeline --fix-done --id C1 --project/);
      assert.match(first.stdout, /the flag is ignored/);
      const [open] = records('pipeline');
      assert.equal(open.outcome, 'fix_needed');
      assert.deepEqual(open.findings_left, []);
      const kept = JSON.parse(readFileSync(open.fix_file, 'utf8'));
      assert.equal(kept.head, reviewed);
      assert.equal(kept.reviewer_profile, 'codex-review');
      assert.equal(kept.review.findings.length, 2);
      assert.deepEqual(records('verdict'), []);

      assert.match(run(pipelineArgs(base)).stderr, /waits for its fix/);
      assert.match(fixDone().stderr, /no commit after the reviewed/);
      writeFileSync(join(tree, 'fix.txt'), 'fixed\n');
      assert.match(fixDone().stderr, /uncommitted changes/);
      commit(tree, 'fix.txt', 'fixed\n');
      const done = fixDone(says(FIXED));
      assert.equal(done.status, 0, done.stderr + done.stdout);
      const last = records('pipeline').at(-1);
      assert.equal(last.outcome, 'fixed');
      assert.equal(last.resumed_from, 'fix_needed');
      assert.equal(last.fix_round.profile, 'orchestrator');
      assert.deepEqual(last.findings_left.map((f) => f.id), ['F02']);
      const prompt = readFileSync(records('run').at(-1).prompt, 'utf8');
      assert.match(prompt, /fix\.txt/);
      assert.doesNotMatch(prompt, /diff --git a\/work\.txt/);
      assert.equal(records('verdict').length, 1);

      const third = fixDone();
      assert.equal(third.status, 2);
      assert.match(third.stderr, /the one fix of C1 already ran \(fixed\)/);
      assert.equal(records('run').length, 2);
    });

    it('runs once when it is called twice at the same time, and records the commit it reviewed', async () => {
      run(pipelineArgs(work()), says(WITH_MAJOR));
      const fixed = commit(tree, 'fix.txt');
      const [ready, go] = [join(root, 'ready'), join(root, 'go')];
      const first = runDelegateAsync(['pipeline', '--fix-done', '--id', 'C1'], { ...baseEnv, ...says(FIXED),
        FAKE_READY_FILE: ready, FAKE_WAIT_FILE: go, FAKE_WAIT_TIMEOUT: '60' }, repoDir);
      while (!existsSync(ready) && first.child.exitCode === null) await tick(20);
      const second = fixDone(says(FIXED));
      commit(tree, 'next.txt');
      writeFileSync(go, '');
      const res = await first.done;
      assert.equal(second.status, 2, second.stdout);
      assert.match(second.stderr, /--fix-done of C1 is already running/);
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(records('pipeline').map((r) => r.outcome), ['fix_needed', 'fixed']);
      assert.equal(records('pipeline').at(-1).head, fixed);
      assert.equal(records('verdict').length, 1);
    });

    it('ends open_majors when the review says the major is still there', () => {
      run(pipelineArgs(work()), says(WITH_MAJOR));
      commit(tree, 'fix.txt');
      assert.equal(fixDone(says(STILL_OPEN)).status, 1);
      assert.equal(records('pipeline').at(-1).outcome, 'open_majors');
      assert.match(fixDone().stderr, /already ran \(open_majors\)/);
    });

    it('ends at a red gate, at a file outside the card and at a gate that moves HEAD', () => {
      const base = work();
      const gates = [
        [['--gate', 'test ! -f fix-0.txt', '--gate-retries', '0'], 'gate_failed'],
        [['--files', '*.txt', '--forbidden-path', 'fix-1.txt'], 'scope_violation'],
        [['--gate', 'test ! -f fix-2.txt || git commit -q --allow-empty -m moved'], 'gate_failed'],
      ];
      gates.forEach(([extra, outcome], i) => {
        assert.equal(run(pipelineArgs(base, extra), says(WITH_MAJOR)).status, 1);
        assert.equal(records('pipeline').at(-1).outcome, 'fix_needed', outcome);
        commit(tree, `fix-${i}.txt`);
        assert.equal(fixDone(says(FIXED)).status, 1);
        assert.equal(records('pipeline').at(-1).outcome, outcome);
      });
    });

    it('stays open when it is paused, and refuses a rewritten history', () => {
      const base = work();
      const reviewed = git(tree, 'rev-parse', 'HEAD');
      run(pipelineArgs(base), says(WITH_MAJOR));
      const fixed = commit(tree, 'fix.txt');
      git(tree, 'reset', '-q', '--hard', base);
      commit(tree, 'other.txt');
      assert.match(fixDone().stderr, /is not in the history/);
      git(tree, 'reset', '-q', '--hard', fixed);
      assert.notEqual(reviewed, fixed);
      ok(['pause']);
      assert.equal(fixDone(says(FIXED)).status, 1);
      assert.equal(records('pipeline').at(-1).outcome, 'fix_needed');
      assert.deepEqual(records('verdict'), []);
      ok(['resume']);
      assert.equal(fixDone(says(FIXED)).status, 0);
    });

    it('takes no other option, and names an unknown or ambiguous id', () => {
      assert.match(run(['pipeline', '--fix-done']).stderr, /needs --id/);
      assert.match(fixDone({}, ['--route', 'flash']).stderr, /--route cannot be given/);
      assert.match(fixDone().stderr, /no fix is open for C1/);
      const base = work();
      for (const project of ['one', 'two']) {
        run(pipelineArgs(base, ['--project', project]), says(WITH_MAJOR));
      }
      assert.match(fixDone().stderr, /add --project one or two/);
    });

    it('is also what a review finished later asks for', () => {
      run(pipelineArgs(work()), LIMIT);
      assert.equal(records('pipeline')[0].outcome, 'review_pending');
      const later = run(['review-pending', '--id', 'C1', '--confirmed'],
        says(WITH_MAJOR));
      assert.equal(later.status, 1, later.stderr);
      assert.match(later.stdout, /pipeline --fix-done --id C1/);
      assert.equal(records('pipeline').at(-1).outcome, 'fix_needed');
      assert.deepEqual(records('verdict'), []);
      commit(tree, 'fix.txt');
      assert.equal(fixDone(says(FIXED)).status, 0);
    });
  });

  describe('a workstream card', () => {
    const ws = (args, env) => ok(['workstream', ...args], env);
    const state = (id = 'C1') => JSON.parse(ws(['status', '--json']).stdout).items.find((i) => i.id === id).state;
    const next = () => JSON.parse(ws(['next', '--json']).stdout);
    const addArgs = (extra = []) => ['workstream', 'add', 'card', '--id', 'C1', '--title', 'own work',
      '--role', 'implement', '--route', 'orchestrator', '--gate', 'true', '--branch', 'feat/c1',
      '--worktree', tree, '--card', card, '--review-card', reviewCard, ...extra];
    function open() {
      config({ review_routes: { anthropic: ['codex-review'] } });
      ws(['init', 'WS', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off', '--home', repoDir, '--integration-ref', 'main']);
      ok(addArgs());
      ws(['batch', 'open', '1', '--state', 'STATE.md', '--weekly-pct', '1', '--item', 'C1']);
      const said = JSON.parse(ws(['say', '--text', 'yes', '--json']).stdout);
      ws(['approve', '--message', said.id, '--route', 'orchestrator,flash', '--review-route', 'codex-review']);
    }
    const pipeline = (env) => run(['pipeline', '--workstream', 'WS', '--item', 'C1'], env);

    it('takes its review route from the config, or says which key is missing', () => {
      ws(['init', 'WS', '--goal', 'g', '--done-when', 'd', '--plan-review', 'off', '--home', repoDir, '--integration-ref', 'main']);
      const missing = run(addArgs());
      assert.equal(missing.status, 2);
      assert.match(missing.stderr, /set review_routes\.anthropic/);
      config({ orchestrator_family: 'nobody' });
      assert.match(run(addArgs()).stderr, /unknown family/);
      config({ review_routes: { anthropic: ['codex-review'] } });
      const mixed = run(addArgs(['--review-route', 'codex-review']).map(
        (v) => (v === 'orchestrator' ? 'orchestrator,flash' : v)));
      assert.match(mixed.stderr, /goes alone in a route/);
      ok(addArgs());
      const item = JSON.parse(ws(['status', '--json']).stdout).items[0];
      assert.equal(item.review_route, 'codex-review');
    });

    it('starts from the merge base and closes the batch without a drop', () => {
      open();
      assert.match(next().action.text, /write C1 yourself in .*tree \(branch feat\/c1\)/);
      const early = pipeline();
      assert.equal(early.status, 2);
      assert.match(early.stderr, /no commit after/);
      assert.equal(state(), 'written');
      commit(tree, 'work.txt');
      const res = pipeline();
      assert.equal(res.status, 0, res.stderr);
      assert.match(state(), /^(passed|ci)$/); // `ci` when `gh` does not answer
      ws(['batch', 'close', '--weekly-pct', '1']);
    });

    it('keeps the batch open until the fix is reviewed', () => {
      open();
      pipeline();
      commit(tree, 'work.txt');
      assert.equal(pipeline(says(WITH_MAJOR)).status, 1);
      assert.equal(state(), 'fix_needed');
      assert.match(next().action.command, /pipeline --fix-done --id C1 --project WS$/);
      assert.match(pipeline().stderr, /waits for its fix/);
      const close = run(['workstream', 'batch', 'close', '--weekly-pct', '1']);
      assert.equal(close.status, 1);
      assert.match(close.stdout + close.stderr, /without verdict: C1/);
      commit(tree, 'fix.txt');
      const done = fixDone(says(FIXED));
      assert.equal(done.status, 0, done.stderr);
      assert.match(state(), /^(passed|ci)$/); // `ci` when `gh` does not answer
      ws(['batch', 'close', '--weekly-pct', '1']);
    });

    it('moves on when its pending review ends, and refuses the fix of a dropped card', () => {
      open();
      pipeline();
      commit(tree, 'work.txt');
      pipeline(LIMIT);
      assert.equal(state(), 'review_pending');
      run(['review-pending', '--id', 'C1', '--confirmed'], says(WITH_MAJOR));
      assert.equal(state(), 'fix_needed');
      commit(tree, 'fix.txt');
      ws(['drop', 'C1', '--reason', 'not needed']);
      assert.match(fixDone().stderr, /card "C1" is dropped/);
    });
  });
});
