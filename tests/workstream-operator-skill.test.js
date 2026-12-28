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
const EXPECTED_ARGUMENT_HINT = '[status|decide|triage|add|edit|policy|wait-ci|start|close]';
const EXPECTED_FLOWS = [
  'status', 'decide', 'triage', 'add', 'edit', 'policy', 'wait-ci', 'start', 'close',
];
const ALLOWED_WORKSTREAM_VERBS = new Set([
  'list', 'inbox', 'say', 'status', 'next', 'decide', 'triage', 'add', 'done', 'drop', 'close',
  'overview', 'edit', 'policy', 'wait-ci',
]);
const PROHIBITED_LITERALS = [
  'pipeline',
  'advance',
  'run',
  'record',
  'resume',
  'kill',
  'merge',
  'workstream batch open/usage/close',
  'workstream approve',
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
      /hand off to `\/atomic-skills:batch` upon explicit operator request/,
    );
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
    assert.equal(
      verbs.includes('approve'),
      false,
      'approve must never appear as an executable delegate.py command',
    );
  });

  it('defines the {{ARG_VAR}} contract for all nine flows, absent default, start handoff, and unknown/approve rejection', () => {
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
    assert.match(body, /`start` — .*hand off explicitly to `\/atomic-skills:batch`/);
    assert.match(
      body,
      /Any other token \(including `approve`, which is not accepted and is not a flow\) — show the nine valid flows/,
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
