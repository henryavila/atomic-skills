// The project's quality gate inside a workstream (leva 3B).
import { afterEach, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from './helpers/delegate-runner-kit.js';
import { workstreamKit } from './helpers/workstream-kit.js';

const COMMAND = 'bash scripts/qa.sh';
// `full` fails when both halves are in the tree: each card alone is green.
const QA = '#!/bin/bash\nif [ "$1" = full ] && [ -f a.txt ] && [ -f b.txt ]; then echo broken together; exit 1; fi\n';

describe('the quality gate of a workstream', () => {
  let kit;
  beforeEach(() => { kit = workstreamKit('as-ws-quality-'); });
  afterEach(() => kit.clean());

  function commit(files, cwd = kit.repo) {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), text);
    }
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'files');
    return git(cwd, 'rev-parse', 'HEAD');
  }
  const regime = () => commit({
    'scripts/qa.sh': QA, 'qa/ratchet.py': '', 'qa/stacks.tsv': '', 'qa/ceilings.tsv': '',
    'qa/dimensions.tsv': '', 'qa/debt/js.complexity.tsv': 'a.js:f\t20\n',
  });
  const init = (extra = []) => kit.init(['--plan-review', 'off', ...extra]);
  const quality = () => kit.status().policy.quality_gate;

  // A leva with a package branch checked out in its own worktree.
  function openPackage() {
    regime();
    init();
    const wt = join(kit.root, 'pkg');
    git(kit.repo, 'worktree', 'add', '-q', '-b', 'pkg', wt, 'main');
    kit.ok(['batch', 'open', '1', '--state', 'STATE.md', '--weekly-pct', '1', '--package-branch', 'pkg']);
    return wt;
  }
  const pull = (head, state = 'OPEN', checks = [{ status: 'COMPLETED', conclusion: 'SUCCESS' }]) => ({
    FAKE_GH_LIST_JSON: JSON.stringify([{ number: 1, state, url: 'u', headRefOid: head, statusCheckRollup: checks }]) });
  const close = (env) => kit.ws(['batch', 'close', '--weekly-pct', '2'], env);

  it('init records an installed, partial or absent regime, and the refusal', () => {
    assert.match(init().stdout, /quality gate: absent/);
    assert.equal(quality().state, 'absent');
    kit.ok(['policy', 'set', '--quality-gate', 'none', '--message', kit.say('not now')]);
    assert.deepEqual(quality(), { state: 'declined', command: null });
  });

  it('init records the command of an installed regime, also under another name', () => {
    regime();
    init();
    assert.deepEqual(quality(), { state: 'installed', command: COMMAND });
    kit.ok(['policy', 'set', '--quality-gate', 'make quality', '--message', kit.say('use make')]);
    assert.deepEqual(quality(), { state: 'installed', command: 'make quality' });
  });

  it('a partial regime names what is missing and enforces nothing', () => {
    commit({ 'qa/ratchet.py': '' });
    assert.match(init().stdout, /quality gate: partial \(missing: .*scripts\/qa\.sh/);
    kit.ok(['batch', 'open', '1', '--state', 'S', '--weekly-pct', '1', '--package-branch', 'pkg']);
    assert.equal(close(pull('a'.repeat(40), 'OPEN', [])).status, 0);
  });

  it('warns about a card whose gate does not start with the project gate', () => {
    regime();
    init();
    assert.match(kit.addCard('C1').stderr, /warning: .*bash scripts\/qa\.sh changed/);
    assert.equal(kit.addCard('C2', ['--gate', `${COMMAND} changed && true`]).stderr, '');
  });

  it('two cards green alone and broken together stop the close', () => {
    const wt = openPackage();
    commit({ 'a.txt': 'a' }, wt);
    const head = commit({ 'b.txt': 'b' }, wt);
    const red = kit.ws(['batch', 'gate']);
    assert.equal(red.status, 1, red.stderr);
    const refused = close(pull(head, 'OPEN', []));
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, new RegExp(`${head.slice(0, 10)}.*workstream batch gate`));
  });

  it('the full gate green on the final commit closes the leva, and only on that commit', () => {
    const wt = openPackage();
    let head = commit({ 'a.txt': 'a' }, wt);
    kit.ok(['batch', 'gate']);
    writeFileSync(join(wt, 'c.txt'), 'dirty');
    assert.match(kit.ws(['batch', 'gate']).stderr, /uncommitted/);
    head = commit({ 'c.txt': 'c' }, wt);
    assert.equal(close(pull(head, 'OPEN', [])).status, 1, 'the gate ran on the commit before');
    kit.ok(['batch', 'gate']);
    assert.equal(close(pull(head, 'OPEN', [])).status, 0);
  });

  it('runs the gate the leva opened with, not one the policy took later', () => {
    const wt = openPackage();
    commit({ 'a.txt': 'a', 'b.txt': 'b' }, wt);
    kit.ok(['policy', 'set', '--quality-gate', 'true', '--message', kit.say('weaker')]);
    assert.equal(kit.ws(['batch', 'gate']).status, 1);
    assert.equal(kit.events('batch_gate').at(-1).data.command, `${COMMAND} full`);
  });

  it('a green CI counts only for the final commit, and no check is not a green CI', () => {
    const wt = openPackage();
    const old = commit({ 'a.txt': 'a' }, wt);
    assert.match(close(pull(old, 'OPEN', [])).stdout, /batch gate/);
    const head = commit({ 'c.txt': 'c' }, wt);
    assert.match(close(pull(old)).stdout, /pkg is at .* and the pull request at/);
    assert.equal(close(pull(head)).status, 0);
  });

  it('shows the debt of the leva and refuses the close when it rose', () => {
    const wt = openPackage();
    const head = commit({ 'qa/debt/js.complexity.tsv': 'a.js:f\t20\nb.js:g\t17\n' }, wt);
    const env = pull(head);
    const { batch } = kit.status(env);
    assert.equal(batch.quality.debt_open.items, 1);
    assert.equal(batch.quality.debt_now.items, 2);
    assert.match(kit.ok(['status'], env).stdout, /debt: 1 item\(s\) at the open, 2 now/);
    assert.match(close(env).stdout, /debt rose: js\.complexity/);
    const paid = commit({ 'qa/debt/js.complexity.tsv': '' }, wt);
    assert.equal(close(pull(paid)).status, 0);
  });
});
