// delegate.md holds the rules and the loop; the detail lives in
// skills/shared/delegate-assets/delegate-*.md, read on demand. A reference file
// nobody points to is a rule nobody reads, so each one needs a pointer that says
// when to read it, and each pointer needs its file.
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');
const skill = readFileSync(join(REPO_ROOT, 'skills/core/delegate.md'), 'utf8');
const references = readdirSync(ASSETS).filter(name => /^delegate-.*\.md$/.test(name));

describe('delegate skill reference files', () => {
  it('has reference files', () => {
    assert.ok(references.length > 0);
  });

  for (const name of references) {
    it(`says when to read ${name}`, () => {
      const row = skill.split('\n').find(line => line.startsWith(`| \`{{ASSETS_PATH}}/${name}\` |`));
      assert.ok(row, `no row for ${name} in the reference table of delegate.md`);
      const [, , when, what] = row.split('|').map(cell => cell.trim());
      assert.ok(when.length > 10, `${name} has no "read it when"`);
      assert.ok(what.length > 10, `${name} does not say what it holds`);
    });
  }

  it('points only to files that exist', () => {
    const names = [...skill.matchAll(/\{\{ASSETS_PATH\}\}\/([\w-]+\.\w+)/g)].map(match => match[1]);
    for (const name of new Set(names)) {
      assert.ok(existsSync(join(ASSETS, name)), `${name} is named in delegate.md and does not exist`);
    }
  });
});
