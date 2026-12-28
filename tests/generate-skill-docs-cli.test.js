import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../scripts/generate-skill-docs.js';
import { REPO_ROOT, captureOutput, copyRepoPaths } from './helpers/cli-project.js';

// The committed docs/skills/ pages are the known-good render: check-docs keeps them in sync.
const COMMITTED_DOCS_DIR = join(REPO_ROOT, 'docs', 'skills');
const COMMITTED_DOCS = readdirSync(COMMITTED_DOCS_DIR).filter((name) => name.endsWith('.md')).sort();

describe('generate-skill-docs CLI', () => {
  let projectRoot;
  let docsDir;

  beforeEach(() => {
    projectRoot = copyRepoPaths(['meta/catalog.yaml', 'skills'], 'skill-docs-cli-');
    docsDir = join(projectRoot, 'docs', 'skills');
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function copyCommittedDocs() {
    cpSync(COMMITTED_DOCS_DIR, docsDir, { recursive: true });
  }

  it('creates docs/skills and writes one page per catalog skill', () => {
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.deepEqual(readdirSync(docsDir).sort(), COMMITTED_DOCS);
    for (const name of COMMITTED_DOCS) {
      assert.equal(
        readFileSync(join(docsDir, name), 'utf8'),
        readFileSync(join(COMMITTED_DOCS_DIR, name), 'utf8'),
        name,
      );
    }
    assert.equal(output.stdout(), `✓ ${COMMITTED_DOCS.length} skill docs generated in docs/skills/`);
  });

  it('passes --check when every page is in sync', () => {
    copyCommittedDocs();
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(output.stderr(), '');
  });

  it('fails --check and names the page that is stale', () => {
    copyCommittedDocs();
    const stalePage = COMMITTED_DOCS[0];
    writeFileSync(join(docsDir, stalePage), 'stale\n');
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), new RegExp(`✖ docs/skills/${stalePage} is stale`));
    assert.equal(readFileSync(join(docsDir, stalePage), 'utf8'), 'stale\n');
  });

  it('fails --check on a page whose skill left the catalog', () => {
    copyCommittedDocs();
    writeFileSync(join(docsDir, 'ghost.md'), '# Ghost\n');
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), /✖ docs\/skills\/ghost\.md is orphaned/);
  });

  it('only warns about an orphan page when writing, and keeps it', () => {
    copyCommittedDocs();
    writeFileSync(join(docsDir, 'ghost.md'), '# Ghost\n');
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.match(output.stdout(), /⚠ Orphan doc: docs\/skills\/ghost\.md \(skill not in catalog\)/);
    assert.equal(existsSync(join(docsDir, 'ghost.md')), true);
  });
});
