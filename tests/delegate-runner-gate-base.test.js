// A red gate that was red before the card (leva 3C).
import { afterEach, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './helpers/delegate-runner-kit.js';
import { workstreamKit } from './helpers/workstream-kit.js';

// Prints the failing tests listed in reds.txt, as node's TAP reporter does.
const GATE = 'if [ -s reds.txt ]; then while read -r t; do echo "not ok 1 - $t"; done < reds.txt; exit 1; fi';

describe('a failed gate is tried on the base', () => {
  let kit;
  beforeEach(() => { kit = workstreamKit('as-gate-base-'); });
  afterEach(() => kit.clean());

  function base(reds) {
    writeFileSync(join(kit.repo, 'reds.txt'), reds);
    git(kit.repo, 'add', '-A');
    git(kit.repo, 'commit', '-q', '-m', 'base');
  }

  // Runs one card that leaves `reds` as its failing tests; returns its record.
  function card(reds, gate = GATE, init = []) {
    kit.init(['--plan-review', 'off', ...init]);
    kit.addCard('C1', ['--gate', `${gate} # ${Math.random()}`]);
    kit.ok(['approve', '--message', kit.say('yes'), '--route', 'flash', '--review-route', 'codex-review']);
    const wt = join(kit.root, 'wt-C1');
    git(kit.repo, 'worktree', 'add', '-q', '-b', 'feat/C1', wt, 'main');
    writeFileSync(join(wt, 'reds.txt'), reds);
    writeFileSync(join(wt, 'work.txt'), 'work');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'earlier work of this card');
    const res = kit.run(['pipeline', '--workstream', 'WS', '--item', 'C1'],
      kit.steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    return { res, record: kit.records('pipeline').at(-1) };
  }

  it('says gate_failed_on_base when the base fails the same tests', () => {
    base('old test\nother old test\n');
    const { res, record } = card('old test\n');
    assert.equal(res.status, 1);
    assert.equal(record.outcome, 'gate_failed_on_base');
    assert.equal(record.final, 'gate_failed_on_base');
    assert.equal(record.gate_base.result, 'same_failures');
    assert.match(res.stdout, /the base .* fails the same tests: old test/);
    assert.match(kit.next().action.text, /do not fix it in this card/);
    assert.equal(git(kit.repo, 'worktree', 'list').split('\n').length, 2, 'the checkout is removed');
  });

  it('blames the card when the base is green, also on a second run of the card', () => {
    base('');
    const { record } = card('new test\n');
    assert.equal(record.outcome, 'gate_failed');
    assert.equal(record.gate_base.result, 'green');
  });

  it('never blames the base for other tests', () => {
    base('old test\n');
    const { record } = card('old test\nnew test\n');
    assert.equal(record.outcome, 'gate_failed');
    assert.equal(record.gate_base.result, 'inconclusive');
  });

  it('is inconclusive when the base lacks its environment, and the setup command fixes that', () => {
    writeFileSync(join(kit.repo, '.gitignore'), 'deps\n');
    base('old test\n');
    const needs = `[ -f deps ] || [ -f work.txt ] || { echo "Cannot find module x"; echo "not ok 1 - old test"; exit 1; }; ${GATE}`;
    assert.equal(card('old test\n', needs).record.gate_base.result, 'inconclusive');
  });

  it('runs the declared setup in the base checkout', () => {
    writeFileSync(join(kit.repo, '.gitignore'), 'deps\n');
    base('old test\n');
    const needs = `[ -f deps ] || [ -f work.txt ] || { echo "Cannot find module x"; exit 1; }; ${GATE}`;
    const { record } = card('old test\n', needs, ['--gate-setup', 'touch deps']);
    assert.equal(record.outcome, 'gate_failed_on_base');
  });

  it('does not trust a gate that names the worktree of the card', () => {
    base('old test\n');
    const { record } = card('old test\n', `cd ${join(kit.root, 'wt-C1')} && ${GATE}`);
    assert.equal(record.outcome, 'gate_failed');
    assert.match(record.gate_base.reason, /names the worktree/);
  });

  it('does not ask the base when the gate stopped on the environment: the work was not judged', () => {
    base('old test\n');
    const stopped = "echo 'not ok 1 - old test'; echo 'ENVIRONMENT: api-deps: composer install failed (exit 1)'; exit 78";
    const { res, record } = card('old test\n', stopped);
    assert.equal(record.outcome, 'gate_failed');
    assert.match(record.gate_environment, /api-deps/);
    assert.equal(record.gate_base, undefined);
    assert.doesNotMatch(res.stdout, /gate on the base/);
  });
});
