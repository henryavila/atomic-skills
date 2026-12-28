import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { main } from '../scripts/generate-readme.js';
import { REPO_ROOT, captureOutput, copyRepoPaths } from './helpers/cli-project.js';

// The committed README is the known-good render: check-docs keeps it in sync.
const COMMITTED_README = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
const PROJECT_PATHS = ['meta/catalog.yaml', 'skills', 'README.md', 'package.json'];

describe('generate-readme CLI', () => {
  let projectRoot;
  let readmePath;
  let catalogPath;

  beforeEach(() => {
    projectRoot = copyRepoPaths(PROJECT_PATHS, 'readme-cli-');
    readmePath = join(projectRoot, 'README.md');
    catalogPath = join(projectRoot, 'meta', 'catalog.yaml');
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('exits 2 when README.md is missing', () => {
    rmSync(readmePath);
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 2);
    assert.match(output.stderr(), /^ERROR: README\.md not found at /);
  });

  it('exits 2 when meta/catalog.yaml is not valid YAML', () => {
    writeFileSync(catalogPath, 'core: [\n');
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 2);
    assert.match(output.stderr(), /^ERROR: /);
    assert.equal(readFileSync(readmePath, 'utf8'), COMMITTED_README);
  });

  it('exits 1 with the error when the catalog cannot be rendered', () => {
    const catalog = parse(readFileSync(catalogPath, 'utf8'));
    delete catalog.product;
    writeFileSync(catalogPath, stringify(catalog));
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.equal(output.stderr(), 'ERROR: catalog product is required for README envelope');
  });

  it('passes --check when README.md is in sync', () => {
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(output.stderr(), '');
  });

  it('fails --check with the differing lines when README.md is out of sync', () => {
    writeFileSync(readmePath, COMMITTED_README.replace('[SKILLS_TABLE_END]: #', 'stray line\n[SKILLS_TABLE_END]: #'));
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 1);
    const errors = output.stderr();
    assert.match(errors, /README\.md is out of sync with meta\/catalog\.yaml/);
    assert.match(errors, /^- stray line$/m);
    assert.match(errors, /^\+ \[SKILLS_TABLE_END\]: #$/m);
  });

  it('rewrites a stale README.md', () => {
    writeFileSync(readmePath, COMMITTED_README.replace('[SKILLS_TABLE_END]: #', 'stray line\n[SKILLS_TABLE_END]: #'));
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(readFileSync(readmePath, 'utf8'), COMMITTED_README);
    assert.equal(output.stdout(), '✓ README.md regenerated');
  });

  it('leaves an up-to-date README.md alone', () => {
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(readFileSync(readmePath, 'utf8'), COMMITTED_README);
    assert.equal(output.stdout(), '✓ README.md already up to date');
  });
});
