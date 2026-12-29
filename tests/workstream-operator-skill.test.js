import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { extractIronLawFromBody, normalizeIronLaw } from '../scripts/lib/extract-iron-law.js';
import { renderTemplate } from '../src/render.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_PATH = join(REPO_ROOT, 'meta', 'catalog.yaml');
const SKILL_PATH = join(REPO_ROOT, 'skills', 'core', 'workstream.md');

const EXPECTED_IRON_LAW = 'THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.';
const EXPECTED_ARGUMENT_HINT = '[init|status|decide|triage|add|edit|policy|start|pr|wait-ci|close]';
const EXPECTED_FLOWS = [
  'init', 'status', 'decide', 'triage', 'add', 'edit', 'policy', 'start', 'pr', 'wait-ci', 'close',
];
const ALLOWED_WORKSTREAM_VERBS = new Set([
  'list', 'inbox', 'say', 'status', 'next', 'decide', 'triage', 'add', 'done', 'drop', 'close',
  'overview', 'edit', 'policy', 'wait-ci', 'init', 'batch', 'approve', 'advance',
]);
const PROHIBITED_LITERALS = [
  'pipeline',
  'run',
  'record',
  'resume',
  'kill',
  'merge',
  'workstream batch usage/close',
];

function loadInputs() {
  const catalog = parseYaml(readFileSync(CATALOG_PATH, 'utf8'));
  const body = readFileSync(SKILL_PATH, 'utf8');
  return { catalog, entry: catalog.core?.workstream, body };
}

function extractHardGate(body) {
  const match = /<HARD-GATE>([\s\S]*?)<\/HARD-GATE>/.exec(body);
  assert.ok(match, 'skills/core/workstream.md must contain a <HARD-GATE>...</HARD-GATE> block');
  return match[1];
}

function flowSection(body, flow) {
  const start = body.indexOf(`### \`${flow}\``);
  assert.ok(start >= 0, `missing flow section for "${flow}"`);
  const rest = body.slice(start + 4);
  const end = rest.search(/^##+ /m);
  return end < 0 ? body.slice(start) : body.slice(start, start + 4 + end);
}

function extractDelegateVerbs(body) {
  const matches = [...body.matchAll(/\bdelegate\.py\s+(?:workstream\s+)?([a-z][a-z-]*)/g)];
  return matches.map((m) => m[1]);
}

describe('operator skill /atomic-skills:workstream contract', () => {
  it('registers workstream in catalog with version_added 2.10.0, argument_hint, and matching Iron Law', () => {
    const { entry, body } = loadInputs();
    assert.ok(entry, 'meta/catalog.yaml must define core.workstream');
    assert.equal(entry.version_added, '2.10.0');
    assert.equal(entry.argument_hint, EXPECTED_ARGUMENT_HINT);
    assert.equal(entry.iron_law, EXPECTED_IRON_LAW);
    assert.deepEqual(entry.ide_compatibility, ['claude-code', 'antigravity', 'cursor', 'codex']);

    assert.match(body, /^## Iron Law\r?\n\r?\nTHE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES\.$/m);
    assert.equal(normalizeIronLaw(extractIronLawFromBody(body)), EXPECTED_IRON_LAW);
  });

  it('enforces the HARD-GATE prohibited-verbs list and no-session-binding rule', () => {
    const { body } = loadInputs();
    const hardGate = extractHardGate(body);
    const prohibitedBullet = /^- Never run [^\n]+$/m.exec(hardGate);
    assert.ok(prohibitedBullet, '<HARD-GATE> must include the prohibited-verbs bullet');
    for (const token of PROHIBITED_LITERALS) {
      assert.ok(
        prohibitedBullet[0].includes(`\`${token}\``),
        `<HARD-GATE> prohibited-verbs list must literally include backticked token "\`${token}\`"`,
      );
    }
    assert.match(
      hardGate,
      /mutable session binding/i,
      '<HARD-GATE> must forbid selecting or switching a workstream by mutable session binding',
    );
    assert.match(
      hardGate,
      /fresh,\s*single-use captured message id/i,
      '<HARD-GATE> must require a fresh single-use captured message id for decide',
    );
    assert.match(
      hardGate,
      /Never run `workstream policy set` without the operator's explicit yes/,
    );
    assert.match(
      hardGate,
      /Never pass `--force` or run `workstream close` without an explicit owner request/,
    );
    assert.match(
      hardGate,
      /Never start or continue a leva automatically or in the background/,
    );
    assert.match(hardGate, /Never run `workstream batch open` or `workstream approve` outside `start`/);
    assert.match(hardGate, /Never run `workstream advance` without `--message` and `--step`/);
  });

  it('uses only allowed workstream verbs in delegate.py command literals', () => {
    const { body } = loadInputs();
    const verbs = extractDelegateVerbs(body);
    assert.ok(verbs.length >= ALLOWED_WORKSTREAM_VERBS.size, 'expected delegate.py workstream command literals');
    for (const verb of verbs) {
      assert.ok(
        ALLOWED_WORKSTREAM_VERBS.has(verb),
        `disallowed delegate.py command verb "${verb}" in skills/core/workstream.md`,
      );
    }
    for (const line of body.split('\n').filter((text) => /delegate\.py workstream (approve|advance)\b/.test(text))) {
      assert.match(line, /--message <id>/, `a consent command without the captured yes: ${line}`);
    }
    assert.doesNotMatch(body, /delegate\.py workstream batch (usage|close)/);
    assert.doesNotMatch(body, /delegate\.py [^\n]*--force/);
  });

  it('approves the route and opens the leva only in start, after the table and the yes', () => {
    const { body } = loadInputs();
    const outside = body.replace(flowSection(body, 'start'), '');
    assert.doesNotMatch(outside, /delegate\.py workstream (approve|batch)\b/);
    const start = flowSection(body, 'start');
    const order = [
      '| # | Task | Role | Model | Executor route | Review route | Cheap reviewer |',
      'Wait for the explicit yes',
      'workstream batch open <n>',
      'workstream approve --message <id>',
      'Run `atomic-skills:batch`',
    ].map((text) => [text, start.indexOf(text)]);
    order.forEach(([text, at], index) => {
      assert.ok(at >= 0, `start must contain "${text}"`);
      if (index) assert.ok(at > order[index - 1][1], `"${text}" must come after "${order[index - 1][0]}"`);
    });
  });

  it('answers each pull request in pr with one yes per step, and only shows closed and unknown ones', () => {
    const { body } = loadInputs();
    const pr = flowSection(body, 'pr');
    assert.match(pr, /delegate\.py workstream advance <item> --message <id> --step <step>/);
    for (const ci of ['no_pr', 'ci_pending', 'ci_failed', 'ci_green', 'merged', 'closed', 'unknown']) {
      assert.ok(pr.includes(`\`${ci}\``), `pr must say what to do with ${ci}`);
    }
    assert.ok(pr.indexOf('fetch') < pr.indexOf('`integrated`'), 'a merged pull request is fetched before it is cleaned');
    const outside = body.replace(pr, '');
    assert.doesNotMatch(outside, /delegate\.py workstream advance\b/);
  });

  it('keeps batch and delegate from asking again for what start approved', () => {
    const batch = readFileSync(join(REPO_ROOT, 'skills', 'core', 'batch.md'), 'utf8');
    const delegate = readFileSync(join(REPO_ROOT, 'skills', 'core', 'delegate.md'), 'utf8');
    for (const [name, text] of [['batch', batch], ['delegate', delegate]]) {
      assert.match(text, /\/atomic-skills:workstream start/, `${name} must send the operator to start`);
    }
    assert.doesNotMatch(batch, /delegate\.py workstream (approve|batch open)/);
    assert.match(batch, /LEVA <n> FECHADA\. Agora: \/clear/);
    assert.match(extractHardGate(delegate), /outside a workstream/i);
  });

  it('defines the {{ARG_VAR}} contract for all eleven flows, absent default, and unknown/approve rejection', () => {
    const { body } = loadInputs();
    assert.ok(body.includes('{{ARG_VAR}}'), 'skill body must reference {{ARG_VAR}}');
    for (const flow of EXPECTED_FLOWS) {
      assert.match(body, new RegExp(`^### \`${flow}\``, 'm'), `missing flow section for "${flow}"`);
    }
    assert.match(
      body,
      /^- `status` \(or absent `\{\{ARG_VAR\}\}`\) — show the panel and operator queue only; start nothing\.$/m,
    );
    assert.match(
      body,
      /^### `status` \(or absent `\{\{ARG_VAR\}\}`\)\r?\n\r?\nRun the panel reads above and display the panel plus the operator queue\. Do not modify state or start a leva\.$/m,
    );
    assert.match(
      body,
      /Any other token \(including `approve`, which is not accepted and is not a flow\) — show the eleven valid flows/,
    );
    assert.match(
      body,
      /If the first token of `\{\{ARG_VAR\}\}` is unknown \(including `approve`\), show the help list of valid flows and ask the operator; never guess\./,
    );
  });

  it('renders cleanly for claude-code, antigravity, cursor, and codex with {{ASSETS_PATH}} resolved', () => {
    const { body } = loadInputs();
    for (const ideId of ['claude-code', 'antigravity', 'cursor', 'codex']) {
      const rendered = renderTemplate(body, { memory_path: '.ai/memory/' }, ideId, 'user');
      assert.ok(!rendered.includes('{{ASSETS_PATH}}'), `unsubstituted ASSETS_PATH for ${ideId}`);
      assert.ok(!rendered.includes('{{ARG_VAR}}'), `unsubstituted ARG_VAR for ${ideId}`);
      assert.ok(!/\{\{[^}]+\}\}/.test(rendered), `leftover template placeholder for ${ideId}`);
      assert.ok(rendered.includes('_assets/delegate.py'), `missing resolved delegate.py path for ${ideId}`);
    }
  });
});
