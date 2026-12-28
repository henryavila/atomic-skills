import { describe, it, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../scripts/validate-skills.js';
import { MINIMAL_CATALOG, captureOutput, writeSkillProject } from './helpers/cli-project.js';

describe('validate-skills CLI', () => {
  let projectRoot;

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('exits 2 when the catalog file does not exist', () => {
    projectRoot = writeSkillProject();
    const missing = join(projectRoot, 'meta', 'missing.yaml');
    const output = captureOutput();

    const code = main({ args: [missing], projectRoot, out: output.out });

    assert.equal(code, 2);
    assert.equal(output.stderr(), `ERROR: file not found: ${missing}`);
  });

  it('exits 2 when the catalog is not valid YAML', () => {
    projectRoot = writeSkillProject({ catalog: 'core: [\n' });
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 2);
    assert.match(output.stderr(), /^ERROR: failed to parse YAML: /);
  });

  it('exits 2 when the catalog root is not an object', () => {
    projectRoot = writeSkillProject({ catalog: '42\n' });
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 2);
    assert.equal(output.stderr(), 'ERROR: catalog.yaml root is not an object');
  });

  it('reports a valid catalog with its skill count and schema version', () => {
    projectRoot = writeSkillProject();
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(output.stdout(), '✓ All 1 skills valid (schema_version 0.2)');
  });

  it('lists each issue and the total when a skill is invalid', () => {
    projectRoot = writeSkillProject({ catalog: MINIMAL_CATALOG.replace("    purpose: 'Existing skill.'\n", '') });
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 1);
    const errors = output.stderr();
    assert.match(errors, /✖ core\.fix\n {4}- missing required field: purpose/);
    assert.match(errors, /✖ 1 issue\(s\) across 1 skill\(s\) \(of 1 total\)/);
  });

  it('fails on a README mention of an unknown skill when the default catalog is used', () => {
    projectRoot = writeSkillProject({ readme: 'Run `atomic-skills:ghost` first.\n' });
    const output = captureOutput();

    const code = main({ args: [], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), /✖ __readme__\n {4}- README mentions unknown skill "atomic-skills:ghost" at line\(s\) 1/);
  });

  it('does not read the README when a catalog path is given', () => {
    projectRoot = writeSkillProject({ readme: 'Run `atomic-skills:ghost` first.\n' });
    const otherCatalog = join(projectRoot, 'meta', 'other.yaml');
    writeFileSync(otherCatalog, MINIMAL_CATALOG);
    const output = captureOutput();

    const code = main({ args: [otherCatalog], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.equal(output.stdout(), '✓ All 1 skills valid (schema_version 0.2)');
  });
});
