import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { REPO_ROOT, DELEGATE_PY, PYTHON3 } from './helpers/delegate-runner-kit.js';

// A proved major needs a command that was run: the runner reads every
// `proof=shown` of a review that reported no command as `proof=none`, so only
// a proven major opens the fix round. A card answer that contradicts the
// source the card itself names is `against-source` and gives `medium`.
function py(code, ...args) {
  const prelude = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('delegate', ${JSON.stringify(DELEGATE_PY)})
sys.path.insert(0, str(__import__('pathlib').Path(spec.origin).parent))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
`;
  const res = spawnSync(PYTHON3, ['-B', '-c', prelude + code, ...args], { encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

function parseReview(text) {
  return py('print(json.dumps(d.parse_review(sys.argv[1])))', text);
}

const QUOTE = 'the runner refuses the review before launching';
const RAN = 'RAN | node --test a.test.js | exit 1';
const RAN_NONE = 'RAN none | no shell';

function finding(card = 'none', proof = 'shown', id = 'F01') {
  return `${id} | a.js:3 | origin=diff | dup=none | card=${card} | kind=behaviour | reach=normal `
    + `| proof=${proof} | the parser drops the last line | a.js:3`;
}

describe('delegate severity proof', () => {
  describe('card=against-source', () => {
    it('gives medium where the same answers with a quote give major', () => {
      const against = parseReview(`${finding('against-source')}\n${RAN}\nFINDINGS 1\n`);
      assert.equal(against.findings[0].severity, 'medium');
      assert.equal(against.findings[0].answers.card, 'against-source');
      const quote = parseReview(`${finding(`"${QUOTE}"`)}\n${RAN}\nFINDINGS 1\n`);
      assert.equal(quote.findings[0].severity, 'major');
      assert.equal(quote.findings[0].answers.card, QUOTE);
    });

    it('reads a quote whose words are against-source as a quote', () => {
      const review = parseReview(`${finding('"against-source"')}\n${RAN}\nFINDINGS 1\n`);
      assert.equal(review.findings[0].severity, 'major');
      assert.equal(review.findings[0].answers.card, '"against-source"', 'the quote is kept as written');
      assert.match(review.summary_lines[0], / \| card="against-source" /);
    });
  });

  describe('a quoted card that begins with a pipe', () => {
    it('is read as one quote and the finding is classified from its answers', () => {
      const quote = `| ${QUOTE}`;
      const review = parseReview(`${finding(`"${quote}"`)}\n${RAN}\nFINDINGS 1\n`);
      assert.equal(review.findings[0].severity, 'major');
      assert.equal(review.findings[0].answers.card, quote, 'the quote is read to its closing mark');
      assert.equal(review.findings[0].answers.kind, 'behaviour', 'the answers after the quote are still read');
      assert.equal(review.findings[0].problems, undefined);
      assert.match(review.summary_lines[0], / \| card="\| the runner refuses the review before launching" /);
    });
  });

  describe('proof=shown needs a command that was run', () => {
    it('keeps a proved major when the review reports a command', () => {
      const review = parseReview(`${finding()}\n${RAN}\nFINDINGS 1\n`);
      assert.equal(review.findings[0].severity, 'major');
      assert.equal(review.findings[0].problems, undefined);
      assert.deepEqual(review.ran, ['node --test a.test.js']);
    });

    it('reads proof=shown as proof=none when the review reports RAN none', () => {
      const review = parseReview(`${finding()}\n${RAN_NONE}\nFINDINGS 1\n`);
      assert.equal(review.findings[0].severity, 'medium');
      assert.equal(review.findings[0].answers.proof, 'shown', 'the reviewer\'s words are kept');
      assert.deepEqual(review.findings[0].problems, ['proof=shown but the review reported no command']);
      assert.match(review.summary_lines[0], / \| proof=shown but the review reported no command \| /);
    });

    it('reads proof=shown as proof=none when the answer has no RAN line', () => {
      const review = parseReview(`${finding()}\nFINDINGS 1\n`);
      assert.equal(review.findings[0].severity, 'medium');
      assert.equal(review.findings[0].answers.proof, 'shown');
      assert.deepEqual(review.findings[0].problems, ['proof=shown but the review reported no command']);
    });

    it('applies the same rule to a finding a dup points to, whatever order classifies it', () => {
      const review = parseReview([
        'F01 | a.js:3 | origin=diff | dup=F02 | card=none | kind=doc-loose | reach=- '
          + '| proof=none | the doc is vague | a.js:3',
        finding('none', 'shown', 'F02'),
        RAN_NONE,
        'FINDINGS 2',
      ].join('\n'));
      const target = review.findings.find((f) => f.id === 'F02');
      assert.equal(target.severity, 'medium');
      assert.equal(target.answers.proof, 'shown', 'the reviewer\'s words are kept');
      assert.deepEqual(target.problems, ['proof=shown but the review reported no command']);
      assert.deepEqual(review.counts, { major: 0, medium: 1, minor: 0, pre_existing: 0, merged: 1, unclassified: 0 });
    });
  });

  describe('the fix card', () => {
    it('tells the fix executor to reproduce first and to report NOT REPRODUCED', () => {
      const card = py('print(json.dumps(d.fix_card_text("T1", "task", '
        + '["F01 | a.js:3 | the parser drops the last line"])))');
      assert.ok(card.includes('## Reproduce first'), card);
      assert.ok(card.includes('NOT REPRODUCED <id>'), card);
      assert.ok(card.indexOf('## Reproduce first') < card.indexOf('## How to work'), card);
    });
  });
});
