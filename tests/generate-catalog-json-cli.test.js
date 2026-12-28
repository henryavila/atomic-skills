import { describe, it, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../scripts/generate-catalog-json.js';
import { REPO_ROOT, captureOutput, copyRepoPaths } from './helpers/cli-project.js';

// The committed meta/catalog.json is the known-good output: check-docs keeps it
// in sync with meta/catalog.yaml on every commit.
const COMMITTED_JSON = readFileSync(join(REPO_ROOT, 'meta', 'catalog.json'), 'utf8');
const COMMITTED_COUNT = JSON.parse(COMMITTED_JSON).length;

describe('generate-catalog-json CLI', () => {
  let projectRoot;
  let catalogJsonPath;

  before(() => {
    projectRoot = copyRepoPaths(['meta/catalog.yaml'], 'catalog-json-cli-');
    catalogJsonPath = join(projectRoot, 'meta', 'catalog.json');
  });

  after(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('writes meta/catalog.json and reports the skill count', () => {
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(readFileSync(catalogJsonPath, 'utf8'), COMMITTED_JSON);
    assert.equal(output.stdout(), `✓ meta/catalog.json generated (${COMMITTED_COUNT} skills)`);
  });

  it('passes --check when the file matches and leaves it untouched', () => {
    writeFileSync(catalogJsonPath, COMMITTED_JSON);
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(readFileSync(catalogJsonPath, 'utf8'), COMMITTED_JSON);
    assert.equal(output.stderr(), '');
  });

  it('passes --check when the file differs only by CRLF line endings', () => {
    const crlf = COMMITTED_JSON.replace(/\n/g, '\r\n');
    writeFileSync(catalogJsonPath, crlf);
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(readFileSync(catalogJsonPath, 'utf8'), crlf);
  });

  it('fails --check when the file is stale', () => {
    writeFileSync(catalogJsonPath, '[]\n');
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), /meta\/catalog\.json is stale/);
    assert.equal(readFileSync(catalogJsonPath, 'utf8'), '[]\n');
  });

  it('fails --check when the file is missing', () => {
    rmSync(catalogJsonPath, { force: true });
    const output = captureOutput();

    const code = main({ args: ['--check'], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), /meta\/catalog\.json is stale/);
  });
});
