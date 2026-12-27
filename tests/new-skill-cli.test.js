import { describe, it, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { main } from '../scripts/new-skill.js';
import { MINIMAL_CATALOG, captureOutput, writeSkillProject } from './helpers/cli-project.js';

describe('new-skill CLI', () => {
  let projectRoot;

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function catalogText() {
    return readFileSync(join(projectRoot, 'meta', 'catalog.yaml'), 'utf8');
  }

  function coreBodies() {
    return readdirSync(join(projectRoot, 'skills', 'core')).sort();
  }

  const usageErrors = [
    { args: [], message: '✖ skill name is required (usage: new-skill <name> [options])' },
    { args: ['demo', '--nope'], message: '✖ unknown option: --nope' },
    { args: ['demo', '--title'], message: '✖ --title requires a value' },
    { args: ['demo', 'other'], message: '✖ unexpected argument: other' },
  ];
  for (const { args, message } of usageErrors) {
    it(`exits 2 and writes nothing for: ${JSON.stringify(args)}`, () => {
      projectRoot = writeSkillProject();
      const output = captureOutput();

      const code = main({ args, projectRoot, out: output.out });

      assert.equal(code, 2);
      assert.equal(output.stderr(), message);
      assert.equal(catalogText(), MINIMAL_CATALOG);
      assert.deepEqual(coreBodies(), ['fix.md']);
    });
  }

  it('exits 1 and writes nothing when the skill body already exists', () => {
    projectRoot = writeSkillProject();
    const output = captureOutput();

    const code = main({ args: ['fix'], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), /^✖ body already exists: .*fix\.md$/);
    assert.equal(catalogText(), MINIMAL_CATALOG);
  });

  it('exits 1 and writes nothing when the scaffold refuses the name', () => {
    projectRoot = writeSkillProject();
    const output = captureOutput();

    const code = main({ args: ['Bad_Name'], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), /^✖ invalid skill name "Bad_Name"/);
    assert.equal(catalogText(), MINIMAL_CATALOG);
    assert.deepEqual(coreBodies(), ['fix.md']);
  });

  it('prints the planned body on --dry-run without touching any file', () => {
    projectRoot = writeSkillProject();
    const output = captureOutput();

    const code = main({ args: ['demo', '--dry-run'], projectRoot, out: output.out });

    assert.equal(code, 0);
    const printed = output.stdout();
    assert.match(printed, /^\[dry-run\] would write skills\/core\/demo\.md$/m);
    assert.match(printed, /^\[dry-run\] would add core\.demo to meta\/catalog\.yaml$/m);
    assert.match(printed, /^## Iron Law$/m);
    assert.equal(catalogText(), MINIMAL_CATALOG);
    assert.deepEqual(coreBodies(), ['fix.md']);
  });

  it('writes the body and the catalog entry with the given title', () => {
    projectRoot = writeSkillProject();
    const output = captureOutput();

    const code = main({ args: ['demo', '--title', 'Demo Skill'], projectRoot, out: output.out });

    assert.equal(code, 0);
    assert.deepEqual(coreBodies(), ['demo.md', 'fix.md']);
    assert.match(readFileSync(join(projectRoot, 'skills', 'core', 'demo.md'), 'utf8'), /^## Iron Law$/m);
    assert.equal(parse(catalogText()).core.demo.title, 'Demo Skill');
    assert.match(output.stdout(), /^✓ scaffolded core skill "demo"$/m);
  });

  it('exits 1 when the written catalog fails validation', () => {
    const brokenCatalog = MINIMAL_CATALOG.replace("    purpose: 'Existing skill.'\n", '');
    projectRoot = writeSkillProject({ catalog: brokenCatalog });
    const output = captureOutput();

    const code = main({ args: ['demo'], projectRoot, out: output.out });

    assert.equal(code, 1);
    assert.match(output.stderr(), /^✖ scaffold written but validation failed:\n {2}core\.fix\n {4}- missing required field: purpose/);
    assert.equal(existsSync(join(projectRoot, 'skills', 'core', 'demo.md')), true);
  });
});
