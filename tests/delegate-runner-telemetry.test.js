import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DELEGATE_PY, PYTHON3, runDelegate } from './helpers/delegate-runner-kit.js';
import { workstreamKit } from './helpers/workstream-kit.js';

const MAJOR = 'RAN | node --test | 1\nF01 | feature.txt:1 | origin=diff | dup=none | card=none | kind=behaviour | reach=normal | proof=shown | breaks | shown\nFINDINGS 1\n';
const SESSION = { ATOMIC_SKILLS_SESSION: 'session-7' };

describe('delegate runner telemetry and `workstream show`', () => {
  let kit;
  beforeEach(() => { kit = workstreamKit('as-telemetry-'); });
  afterEach(() => kit.clean());

  const pipeline = (id, gate, env, extra = []) => kit.run(['pipeline', '--id', id, '--task', 't', '--role', 'implement',
    '--cwd', kit.repo, '--card', kit.file('card.md', '# Task\n'), '--review-card', kit.file('review.md', '# Review\n{{DIFF_RANGE}}\n'),
    '--route', 'flash', '--review-route', 'codex-review', '--gate', gate, '--gate-retries', '0', '--confirmed', ...extra], env);

  it('ties the runs of a card, its correction and its review to one task and one session', () => {
    const res = pipeline('C-1-FIX', 'true', { ...SESSION, ...kit.steps([{ FAKE_COMMIT_FILE: 'feature.txt' },
      { FAKE_STDERR: 'x\ntokens used\n194,428\n' }]) });
    assert.equal(res.status, 0, res.stderr);
    for (const kind of ['run', 'pipeline', 'verdict']) {
      for (const rec of kit.records(kind)) {
        assert.equal(rec.task_id, 'C-1', kind);
        assert.equal(rec.session, 'session-7', kind);
      }
    }
    const review = kit.records('run').find((rec) => rec.role === 'review');
    assert.deepEqual(review.usage, { total_tokens: 194428 });
    assert.match(kit.run(['report']).stdout, /- tokens \| codex \| \S+: 194428 in 1 of 1 runs/);
  });

  it('a card whose id only contains FIX keeps its own id', () => {
    const res = spawnSync(PYTHON3, ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(dirname(DELEGATE_PY))})
from delegate_lib.telemetry import task_root
print([task_root(x) for x in ("FIX-LOGIN", "PREFIX", "A-1-fix2", "A-1-FIX-REVIEW", "FIX", "A_REV2")])`], { encoding: 'utf8' });
    assert.equal(res.stdout.trim(), "['FIX-LOGIN', 'PREFIX', 'A-1', 'A-1', 'FIX', 'A']", res.stderr);
  });

  it('records why the gate failed', () => {
    const gate = kit.file('gate.sh', 'echo "not ok 1 - adds numbers"\necho "1 failing"\nexit 1\n');
    pipeline('G1', `bash ${gate}`, kit.steps([{ FAKE_COMMIT_FILE: 'feature.txt' }]));
    assert.deepEqual(kit.records('pipeline').at(-1).gate_failure,
      { cause: 'tests', tests: ['adds numbers'], last_line: '1 failing' });
    assert.match(kit.run(['report']).stdout, /- gate failures: tests 1/);
  });

  it('a gate that passed has no cause', () => {
    pipeline('G2', 'true', kit.steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal('gate_failure' in kit.records('pipeline').at(-1), false);
  });

  it('keeps the result of each finding, from the pipeline and from the orchestrator', () => {
    const res = pipeline('F1', 'true', kit.steps([{ FAKE_COMMIT_FILE: 'feature.txt' },
      { FAKE_LAST_MESSAGE: MAJOR }, { FAKE_COMMIT_FILE: 'fix.txt' },
      { FAKE_LAST_MESSAGE: 'RAN | node --test | 0\nMAJOR F01 fixed | the test passes\nFINDINGS 0\n' }]));
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.deepEqual(kit.records('verdict').at(-1).finding_results, { F01: 'fixed' });
    const record = (...args) => kit.run(['record', '--id', 'F2', '--gate-host', 'pass', '--delivered', 'yes', ...args]);
    assert.equal(record('--review-by', 'codex-review', '--finding', 'F01=confirmed', '--finding', 'F02=false').status, 0);
    assert.deepEqual(kit.records('verdict').at(-1).finding_results, { F01: 'confirmed', F02: 'false' });
    assert.match(kit.run(['report']).stdout, /- findings \| codex-review: confirmed 1; false 1; fixed 1/);
    assert.equal(record('--finding', 'F01=confirmed').status, 2);
    assert.equal(record('--review-by', 'x', '--finding', 'F01=maybe').status, 2);
  });

  it('a run refused before it starts has a start time and is no loose end', () => {
    kit.init(['--plan-review', 'off']);
    const card = kit.file('big.md', 'x'.repeat(620000));
    const res = runDelegate(['run', '--id', 'BIG', '--task', 't', '--role', 'review', '--profile', 'codex-review',
      '--author-family', 'anthropic', '--cwd', kit.repo, '--card', card, '--confirmed'], kit.env, kit.repo);
    assert.notEqual(res.status, 0);
    const rec = kit.records('run').at(-1);
    assert.equal(rec.failure, 'review_input_too_large');
    assert.ok(!Number.isNaN(Date.parse(rec.started)));
    assert.equal(rec.launched, false);
    assert.deepEqual(kit.status().loose_ends, []);
  });

  it('workstream show prints one item, and the status when no item is named', () => {
    kit.init(['--plan-review', 'off']);
    kit.addCard('C-01');
    const shown = JSON.parse(kit.ok(['show', 'C-01', '--json']).stdout);
    assert.equal(shown.id, 'C-01');
    assert.equal(shown.route, 'flash');
    assert.ok(shown.state);
    assert.match(readFileSync(shown.card_file, 'utf8'), /Do the work/);
    assert.match(kit.ok(['show', 'C-01']).stdout, /^state: \S+/m);
    assert.match(kit.ok(['show']).stdout, /^goal: ship it/m);
    assert.match(kit.ok(['show', 'WS']).stdout, /^goal: ship it/m);
    const missing = kit.ws(['show', 'NOPE']);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /names no item/);
  });
});
