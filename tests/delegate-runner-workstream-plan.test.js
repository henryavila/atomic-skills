// The plan of a workstream is reviewed before any card runs (leva 3A).
import { afterEach, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { workstreamKit } from './helpers/workstream-kit.js';

const ROUTE = ['--route', 'flash', '--review-route', 'codex-review'];
const MAJOR = 'F01 | plan.md:3 | origin=diff | dup=none | card=none | kind=behaviour | reach=normal | proof=shown '
  + '| the card has no verifiable end | read it\nRAN | cat plan.md | exit 0\nFINDINGS 1\n';

describe('delegate.py workstream plan', () => {
  let kit;
  beforeEach(() => { kit = workstreamKit('as-ws-plan-'); });
  afterEach(() => kit.clean());

  const init = (extra = []) => kit.init(['--plan-review-route', 'codex-review', ...extra]);
  const runCard = (id = 'C1') => kit.run(['pipeline', '--workstream', 'WS', '--item', id],
    kit.steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));

  // Runs the review command `workstream plan` prints, as the skill does.
  function review(env = {}, args = []) {
    const out = kit.ok(['plan', ...args]).stdout;
    const line = out.split('\n').find((text) => text.includes(' review --kind plan '));
    assert.ok(line, out);
    const words = line.trim().split(' ').map((word) => word.replace(/^'|'$/g, ''));
    const id = words[words.indexOf('--id') + 1];
    return { id, res: kit.run(words.slice(words.indexOf('review')), env) };
  }

  const approve = (extra = []) => kit.ws(['approve', '--message', kit.say('yes'), ...ROUTE, ...extra]);

  it('is required from init on, with its reviewers in the policy', () => {
    const shown = JSON.parse(kit.ok(['init', 'WS', '--goal', 'g', '--done-when', 'd', '--home', kit.repo,
      '--integration-ref', 'main', '--plan-review-route', 'codex-review', '--show']).stdout);
    assert.deepEqual(shown.policy.plan_review_route, ['codex-review']);
    assert.equal(existsSync(kit.folder), false, '--show creates nothing');
    init();
    const { policy } = kit.status();
    assert.equal(policy.plan_review, 'required');
    assert.deepEqual(policy.plan_review_route, ['codex-review']);
  });

  it('refuses a plan route with a cheap reviewer or Muse', () => {
    const res = kit.ws(['init', 'WS', '--goal', 'g', '--done-when', 'd', '--home', kit.repo,
      '--plan-review-route', 'claude-review']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--plan-review-route/);
  });

  it('refuses a required plan review with no reviewer configured, and says how to name one', () => {
    const args = ['init', 'WS', '--goal', 'g', '--done-when', 'd', '--home', kit.repo, '--integration-ref', 'main'];
    const res = kit.ws(args);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--plan-review-route <profiles>.*review_routes\.anthropic/);
    assert.equal(existsSync(kit.folder), false);
    init(['--plan-review', 'off']);
    const set = kit.ws(['policy', 'set', '--plan-review', 'required', '--plan-review-route', '', '--message', kit.say('on')]);
    assert.equal(set.status, 2);
  });

  it('refuses a card whose plan nobody reviewed, and next says what to do', () => {
    init();
    kit.addCard('C1');
    const { action } = kit.next();
    assert.equal(action.kind, 'review_plan');
    assert.match(action.command, /workstream plan --workstream WS/);
    assert.equal(approve().status, 0);
    const res = runCard();
    assert.equal(res.status, 2);
    assert.match(res.stderr, /card "C1" has no reviewed plan/);
  });

  it('the happy path spends one operator message', () => {
    init();
    kit.addCard('C1', ['--files', 'feature.txt']);
    const { id, res } = review();
    assert.equal(res.status, 0, res.stderr);
    const plan = readFileSync(join(kit.folder, 'plan.md'), 'utf8');
    for (const text of ['ship it', 'tests pass', 'C1', 'feature.txt', 'cards/C1.md']) {
      assert.ok(plan.includes(text), `plan.md names ${text}`);
    }
    kit.ok(['plan', '--reviewed', id]);
    assert.equal(kit.next().action.kind, 'approve_route');
    assert.equal(approve().status, 0);
    const ran = runCard();
    assert.equal(ran.status, 0, ran.stderr);
    const used = kit.events().filter((event) => event.data.message);
    assert.equal(used.length, 1);
  });

  it('records the corrected cards, asks what changed, and does not review them again', () => {
    init();
    kit.addCard('C1');
    const { id, res } = review({ FAKE_STDOUT: MAJOR, FAKE_LAST_MESSAGE: MAJOR });
    assert.equal(res.status, 0, res.stderr);
    kit.ok(['card', 'C1', '--card', kit.file('fixed.md', '# card C1\nDone when the test passes.\n'),
      '--files', 'feature.txt']);
    const silent = kit.ws(['plan', '--reviewed', id]);
    assert.equal(silent.status, 2);
    assert.match(silent.stderr, /--changes/);
    kit.ok(['plan', '--reviewed', id, '--changes', 'C1 names its test', '--unresolved', 'F02 is yours']);
    const shown = kit.status().plan_review;
    assert.deepEqual(shown.changed, ['C1']);
    assert.equal(shown.changes, 'C1 names its test');
    assert.deepEqual(shown.unresolved, ['F02 is yours']);
    assert.deepEqual(shown.waiting, []);
    assert.equal(shown.counts.major, 1);
    assert.deepEqual(kit.status().items[0].files, ['feature.txt']);
    assert.match(kit.ws(['plan', '--reviewed', id, '--changes', 'again']).stderr, /already recorded/);
    assert.equal(approve().status, 0);
    assert.equal(runCard().status, 0);
  });

  it('asks for a review of only the card that is new or changed afterwards', () => {
    init();
    kit.addCard('C1');
    kit.addCard('C2');
    kit.ok(['plan', '--reviewed', review().id]);
    kit.ok(['card', 'C2', '--card', kit.file('other.md', '# another card\n')]);
    kit.addCard('C3');
    assert.deepEqual(kit.status().plan_review.waiting, ['C2', 'C3']);
    kit.ok(['plan']);
    assert.deepEqual(Object.keys(kit.events('plan_written').at(-1).data.cards), ['C2', 'C3']);
    assert.equal(approve().status, 0);
    assert.equal(runCard('C1').status, 0);
    assert.match(runCard('C2').stderr, /no reviewed plan/);
  });

  it('takes only a review that read this plan', () => {
    init();
    kit.addCard('C1');
    assert.match(kit.ws(['plan', '--reviewed', 'WS-plan-1']).stderr, /no plan/);
    kit.ok(['plan']);
    assert.match(kit.ws(['plan', '--reviewed', 'WS-plan-1']).stderr, /no review/);
    assert.match(kit.ws(['plan', '--reviewed', 'OTHER']).stderr, /WS-plan-1/);
  });

  it('without a reviewer the cards wait for the operator, whose one yes waives it', () => {
    init();
    kit.addCard('C1');
    const { id, res } = review({ FAKE_EXIT: '1', FAKE_STDOUT: '', FAKE_LAST_MESSAGE: '' });
    assert.notEqual(res.status, 0);
    assert.equal(kit.ws(['plan', '--reviewed', id]).status, 2);
    assert.equal(approve().status, 0);
    assert.match(runCard().stderr, /no reviewed plan/);
    assert.equal(approve(['--waive-plan-review']).status, 0);
    assert.equal(runCard().status, 0);
    assert.match(approve(['--waive-plan-review']).stderr, /no card waits/);
  });

  it('a workstream without the policy key runs as before, until the policy changes', () => {
    init(['--plan-review', 'off']);
    kit.addCard('C1');
    assert.equal(kit.next().action.kind, 'approve_route');
    assert.equal(approve().status, 0);
    kit.ok(['policy', 'set', '--plan-review', 'required', '--plan-review-route', 'codex-review',
      '--message', kit.say('review plans')]);
    assert.match(runCard().stderr, /no reviewed plan/);
  });

  it('changes the file rules, gate and deps of a card that has not been delivered', () => {
    init(['--plan-review', 'off']);
    kit.addCard('C1');
    kit.addCard('C2');
    kit.ok(['card', 'C2', '--deps', 'C1', '--gate', 'echo ok', '--files', 'a.txt,b.txt']);
    const item = () => kit.status().items.find((found) => found.id === 'C2');
    assert.deepEqual([item().deps, item().gate, item().files], [['C1'], 'echo ok', ['a.txt', 'b.txt']]);
    assert.match(kit.ws(['card', 'C1', '--deps', 'C2']).stderr, /cycle/);
    assert.match(kit.ws(['card', 'C1']).stderr, /nothing to change/);
    kit.ok(['card', 'C2', '--deps', '']);
    assert.deepEqual(item().deps, []);
    assert.equal(approve().status, 0);
    assert.equal(runCard('C1').status, 0);
    assert.match(kit.ws(['card', 'C1', '--gate', 'echo late']).stderr, /passed/);
  });
});
