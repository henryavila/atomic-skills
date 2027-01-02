import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { DELEGATE_PY, PYTHON3, initGitRepo, makeFakeBin, runDelegate, readLogRecords } from './helpers/delegate-runner-kit.js';

const CLEAN = 'Reviewed the diff.\nRAN | node --test | 0\nFINDINGS 0\n';

/** Run Python against delegate_lib and return the JSON it prints. */
function lib(code) {
  const res = spawnSync(PYTHON3, ['-c', `import json,sys\nsys.path.insert(0, ${JSON.stringify(dirname(DELEGATE_PY))})\n${code}`], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

describe('delegate runner: runs that stopped, status lines and repeated fixes', () => {
  let root; let atomicHome; let repoDir; let baseEnv; let seqDir; let cardPath; let reviewCard; let outDir;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-recovery-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    seqDir = join(root, 'seq');
    outDir = join(root, 'out');
    for (const dir of [atomicHome, repoDir, seqDir, join(root, 'home')]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task\nDo it.\n');
    reviewCard = join(root, 'review.md');
    writeFileSync(reviewCard, '# Review\n{{DIFF_RANGE}}\n');
    baseEnv = {
      PATH: `${makeFakeBin(root).binDir}:${process.env.PATH}`,
      HOME: join(root, 'home'), ATOMIC_SKILLS_HOME: atomicHome, DELEGATE_PEAK_WINDOWS: '',
      FAKE_STDOUT: CLEAN, FAKE_LAST_MESSAGE: CLEAN,
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const steps = (configs) => {
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: seqDir };
  };
  const pipeline = (id, extra = []) => ['pipeline', '--id', id, '--task', 't', '--role', 'implement',
    '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', 'true',
    '--review-card', reviewCard, '--review-route', 'codex-review', '--out', outDir, '--confirmed', ...extra];
  const seedLog = (records) => {
    mkdirSync(join(atomicHome, 'delegate'), { recursive: true });
    writeFileSync(join(atomicHome, 'delegate', 'runs.jsonl'), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  };

  it('a model the provider says is unavailable cools down and the next profile runs', () => {
    const res = runDelegate(pipeline('U1', ['--route', 'flash,codex', '--review-route', 'hy4-flash-review']), steps([
      { FAKE_EXIT: '1', FAKE_STDERR: '\u001b[91m\u001b[1mError: \u001b[0mModel unavailable: opencode-go/x\n' },
      { FAKE_COMMIT_FILE: 'feature.txt' },
    ]));
    const recs = readLogRecords(atomicHome);
    assert.equal(recs[0].failure, 'provider_limit', res.stderr);
    assert.equal(recs[1].executor, 'codex');
    const route = runDelegate(['route', '--role', 'implement', '--json', '--cwd', repoDir], baseEnv);
    assert.ok(JSON.parse(route.stdout).profiles.flash.cooling_until);
  });

  it('an ordinary error that mentions a missing model is still an error', () => {
    runDelegate(pipeline('U2'), steps([{ FAKE_EXIT: '1', FAKE_STDERR: 'TypeError: model is undefined\n' }]));
    assert.equal(readLogRecords(atomicHome)[0].failure, 'error');
  });

  it('a run stopped by its time limit after committing goes on to the gate and the review', () => {
    const res = runDelegate(pipeline('S1', ['--timeout', '3', '--allow-short-timeout']), steps([
      { FAKE_COMMIT_ROUNDS: '1', FAKE_SLEEP: '30' }, {},
    ]));
    const recs = readLogRecords(atomicHome);
    assert.equal(recs[0].failure, 'timeout', res.stderr);
    assert.equal(recs.at(-1).outcome, 'reviewed');
    assert.equal(recs.at(-1).executor_stopped_after_commit, 'timeout');
    assert.match(readFileSync(join(outDir, 'S1.summary.md'), 'utf8'), /was stopped \(timeout\) after committing/);
  });

  it('a stopped run whose only commit is the checkpoint does not go on', () => {
    runDelegate(pipeline('S2', ['--timeout', '3', '--allow-short-timeout']), steps([
      { FAKE_EARLY_TOUCH: 'half.txt', FAKE_SLEEP: '30' }, {},
    ]));
    const last = readLogRecords(atomicHome).at(-1);
    assert.equal(last.outcome, 'executor_failed');
    assert.equal(last.gate_exit, null);
  });

  it('status lines of earlier findings are kept as statuses, not counted as findings', () => {
    const text = ['F04 | fixed | `a.php:35` cleans old variants', '**F05** | not fixed | still there',
      'F06 | src/a.js:3 | origin=diff | dup=none | card=none | kind=behaviour | reach=normal | proof=none | breaks',
      'FINDINGS 1'].join('\n');
    const out = lib(`from delegate_lib.findings import parse_review, finding_lines
r = parse_review(${JSON.stringify(text)})
print(json.dumps({"ids": [f["id"] for f in r["findings"]], "statuses": r["statuses"], "mismatch": r["findings_mismatch"], "medium": r["counts"]["medium"], "lines": [x[0] for x in finding_lines(${JSON.stringify(text)})]}))`);
    assert.deepEqual(out.ids, ['F06']);
    assert.deepEqual(out.lines, ['F06']);
    assert.deepEqual(out.statuses, { F04: 'fixed', F05: 'not fixed' });
    assert.equal(out.mismatch, false);
  });

  it('a finding that is announced but only has a status line leaves the review incomplete', () => {
    const out = lib(`from delegate_lib.findings import parse_review
print(json.dumps(parse_review("F01 | open | wrong\\nFINDINGS 1")["complete"]))`);
    assert.equal(out, false);
  });

  it('route --role review prints the review route of the author family', () => {
    const res = runDelegate(['route', '--role', 'review', '--author-family', 'deepseek', '--cwd', repoDir], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^review route for deepseek work: \S+/m);
    const json = JSON.parse(runDelegate(['route', '--role', 'review', '--json', '--cwd', repoDir], baseEnv).stdout);
    assert.equal(json.role, 'review');
    assert.ok(json.review_routes.deepseek.length > 0);
  });

  it('route --role review --review-class mechanical agrees with the executor route, and never offers an author its own family', () => {
    const ask = (role) => JSON.parse(runDelegate(['route', '--role', role, '--review-class', 'mechanical', '--json', '--cwd', repoDir], baseEnv).stdout).review_routes;
    assert.deepEqual(ask('review').deepseek, ask('implement').deepseek);
    assert.match(ask('review').deepseek[0], /^claude-/);
    const own = JSON.parse(runDelegate(['route', '--role', 'review', '--author-family', 'anthropic',
      '--review-class', 'mechanical', '--json', '--cwd', repoDir], baseEnv).stdout).review_routes.anthropic;
    assert.ok(own.every((name) => !name.startsWith('claude-')), own.join());
  });

  describe('a second correction of the same card', () => {
    const done = { kind: 'pipeline', id: 'CARD-1-FIX', project: 'repo', outcome: 'reviewed', base: 'a', head: 'b' };

    it('is refused without the operator reason and recorded with it', () => {
      seedLog([done]);
      const refused = runDelegate(pipeline('CARD-1-FIX2'), steps([{ FAKE_COMMIT_FILE: 'f.txt' }, {}]));
      assert.equal(refused.status, 2);
      assert.match(refused.stderr, /CARD-1 was already corrected by CARD-1-FIX/);
      assert.match(refused.stderr, /--operator-reason/);
      assert.equal(readLogRecords(atomicHome).length, 1);
      const res = runDelegate(pipeline('CARD-1-FIX2', ['--operator-reason', 'the gate was wrong']),
        steps([{ FAKE_COMMIT_FILE: 'f.txt' }, {}]));
      assert.equal(res.status, 0, res.stderr);
      assert.equal(readLogRecords(atomicHome).at(-1).operator_reason, 'the gate was wrong');
    });

    it('counts the fix round of the card itself', () => {
      seedLog([{ kind: 'pipeline', id: 'CARD-1', project: 'repo', outcome: 'fixed', base: 'a', head: 'b', fix_round: { state: 'reviewed', head: 'c' } }]);
      const res = runDelegate(pipeline('CARD-1-FIX'), baseEnv);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /already corrected by the fix round of CARD-1/);
    });

    it('applies to a standalone fix run too', () => {
      seedLog([done]);
      const res = runDelegate(['run', '--id', 'CARD-1-fix2', '--task', 't', '--role', 'fix', '--profile', 'flash',
        '--cwd', repoDir, '--card', cardPath, '--confirmed'], baseEnv);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /--operator-reason/);
    });

    it('lets the first correction, a retry of one that changed nothing and another project through', () => {
      seedLog([{ kind: 'pipeline', id: 'CARD-1', project: 'repo', outcome: 'reviewed', base: 'a', head: 'b' },
        { ...done, outcome: 'no_executor', head: 'a' }, { ...done, project: 'other' }]);
      const res = runDelegate(pipeline('CARD-1-FIX2'), steps([{ FAKE_COMMIT_FILE: 'f.txt' }, {}]));
      assert.equal(res.status, 0, res.stderr);
    });
  });
});
