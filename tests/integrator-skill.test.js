import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { extractIronLawFromBody, normalizeIronLaw } from '../scripts/lib/extract-iron-law.js';
import { renderTemplate } from '../src/render.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_PATH = join(REPO_ROOT, 'skills', 'core', 'integrator.md');
const EXAMPLE_PATH = join(REPO_ROOT, 'skills', 'shared', 'integrator-assets', 'integrador.example.md');
const CATALOG_PATH = join(REPO_ROOT, 'meta', 'catalog.yaml');

// Every field the skill reads from the repository file, by its heading in
// `.ci-queue/integrador.md`. The example must carry each one and the skill
// must name each one, so neither drifts from the other.
const FILE_SECTIONS = [
  'Repository',
  'Labels',
  'Integration branch',
  'Delivery note',
  'Gate',
  'Not covered by the gate',
  'Generated files',
  'Conflict rules',
  'Review',
  'Forbidden here',
  'Notice',
];
const LABEL_KEYS = ['ready', 'integrating', 'integration', 'blocked', 'queue', 'queue_failed', 'queue_conflict'];

const body = () => readFileSync(SKILL_PATH, 'utf8');
const example = () => readFileSync(EXAMPLE_PATH, 'utf8');

describe('skill /atomic-skills:integrator contract', () => {
  it('exists with its example repository file', () => {
    assert.ok(existsSync(SKILL_PATH), 'skills/core/integrator.md is missing');
    assert.ok(existsSync(EXAMPLE_PATH), 'skills/shared/integrator-assets/integrador.example.md is missing');
  });

  it('is in the catalog with an Iron Law that matches the body', () => {
    const entry = parseYaml(readFileSync(CATALOG_PATH, 'utf8')).core?.integrator;
    assert.ok(entry, 'meta/catalog.yaml has no core.integrator entry');
    assert.equal(entry.name, 'integrator');
    assert.equal(
      normalizeIronLaw(extractIronLawFromBody(body())),
      normalizeIronLaw(entry.iron_law),
    );
  });

  it('refuses to run without the repository file', () => {
    const text = body();
    assert.match(text, /\.ci-queue\/integrador\.md/);
    assert.match(text, /without it[^.]*stop/i);
  });

  it('reads every field of the repository file, and the example carries each one', () => {
    const text = body();
    const model = example();
    for (const section of FILE_SECTIONS) {
      assert.ok(model.includes(`## ${section}\n`), `example lacks "## ${section}"`);
      assert.ok(text.includes(`**${section}**`), `skill does not name the "${section}" section`);
    }
    for (const key of LABEL_KEYS) {
      assert.ok(model.includes(`| \`${key}\` |`), `example labels table lacks ${key}`);
      assert.ok(text.includes(`\`${key}\``), `skill does not use label key ${key}`);
    }
  });

  it('keeps repository specifics out of the skill: no label names, gate commands or areas', () => {
    const text = body();
    for (const literal of ['integrar-bloqueado', 'integrando', 'ultron run', 'v5-greenfield', 'para-validar', 'sda2']) {
      assert.ok(!text.includes(literal), `skill hardcodes "${literal}"; it belongs in .ci-queue/integrador.md`);
    }
  });

  it('hardcodes none of the example file values: labels named apart from their key, gate and regeneration commands', () => {
    const text = body();
    const model = example();
    const section = (name) => {
      const start = model.indexOf(`## ${name}\n`);
      assert.ok(start >= 0, `example lacks "## ${name}"`);
      const rest = model.slice(start + name.length + 4);
      const end = rest.search(/^## /m);
      return end < 0 ? rest : rest.slice(0, end);
    };
    const rows = (name) => section(name).split('\n').filter((l) => /^\| /.test(l) && !/^\|[- |]+\|$/.test(l)).slice(1)
      .map((l) => l.split('|').slice(1, -1).map((c) => c.trim().replace(/^`|`$/g, '')));
    const values = [];
    for (const [key, label] of rows('Labels')) if (label !== key) values.push(label);
    for (const cells of rows('Gate')) values.push(cells[cells.length - 1]);
    for (const [, command] of rows('Generated files')) values.push(command);
    assert.ok(values.length >= 8, `expected the example tables to yield values, got ${values.length}`);
    for (const value of values) {
      assert.ok(!text.includes(value), `skill hardcodes "${value}" from the example; read it from the file`);
    }
  });

  it('checks queue before merged, and reads the remote and the repository from the file', () => {
    const text = body();
    const queued = text.indexOf('- **Has `queue`**');
    const merged = text.indexOf('- **Merged**');
    assert.ok(queued >= 0 && merged >= 0 && queued < merged, 'the queue state must be checked before the merged one');
    assert.ok(!/\borigin\b/.test(text), 'skill hardcodes the remote "origin"; use <remote>');
    for (const call of text.match(/\bgh pr (?:list|view|create)\b[^\n]*/g) ?? []) {
      assert.match(call, /-R <repo>/, `gh call without -R <repo>: ${call}`);
    }
  });

  it('uses the merge subject GitHub and the ci-queue use', () => {
    assert.match(body(), /git merge --no-ff -m "Merge pull request #<N> from <owner>\/<branch>"/);
  });

  it('closes an original only when its head is in the base branch', () => {
    const text = body();
    assert.match(text, /git merge-base --is-ancestor/);
    assert.match(text, /never clos/i);
  });

  it('lists what the integrator never does', () => {
    const text = body();
    for (const never of ['gh pr merge', 'publish', 'cancel']) {
      assert.ok(text.includes(never), `skill does not forbid "${never}"`);
    }
  });

  it('reviews through the delegate runner with another family and records the verdict', () => {
    const text = body();
    assert.match(text, /\{\{ASSETS_PATH\}\}\/delegate\.py run --id INT-/);
    assert.match(text, /--role review/);
    assert.match(text, /--author-family <family>/);
    assert.match(text, /`anthropic` for Claude/);
    assert.match(text, /\{\{ASSETS_PATH\}\}\/delegate\.py record --id INT-/);
  });

  it('names no fixed tool and keeps Claude Code only parts conditional', () => {
    const text = body();
    for (const literal of ['Bash tool', 'Read tool', 'Write tool', 'Edit tool', '$ARGUMENTS']) {
      assert.ok(!text.includes(literal), `skill names "${literal}"`);
    }
    assert.match(text, /\{\{BASH_TOOL\}\}/);
    assert.match(text, /\{\{#if ide\.claude-code\}\}[\s\S]*?\/loop[\s\S]*?\{\{\/if\}\}/);
  });

  it('renders the /loop line only for Claude Code', () => {
    const claude = renderTemplate(body(), {}, 'claude-code', 'user');
    const codex = renderTemplate(body(), {}, 'codex', 'user');
    assert.match(claude, /\/loop 20m/);
    assert.ok(!codex.includes('/loop'), 'codex render keeps the Claude Code /loop line');
    assert.ok(!codex.includes('{{'), 'codex render left a template variable');
  });
});
