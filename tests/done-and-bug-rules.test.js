import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { globalInstructionBody } from '../src/global-instructions.js';

const CORE = join(dirname(fileURLToPath(import.meta.url)), '../skills/core');
const skill = (name) => readFileSync(join(CORE, `${name}.md`), 'utf8');

describe('one rule for done', () => {
  const rule = (name) => skill(name).split('\n').map((line) => line.trim()).find((line) => line.startsWith('**Done means the user sees it.**'));

  it('is the same paragraph in verify-claim, fix and delegate', () => {
    const wanted = rule('verify-claim');
    assert.ok(wanted, 'verify-claim must carry the rule');
    assert.equal(rule('fix'), wanted);
    assert.equal(rule('delegate'), wanted);
  });
});

describe('a bug report opens fix', () => {
  it('is said by the global instructions in both languages', () => {
    assert.match(globalInstructionBody('en'), /A bug opens `atomic-skills:fix` first/);
    assert.match(globalInstructionBody('pt'), /Um bug abre primeiro a `atomic-skills:fix`/);
  });

  it('is said by delegate, and fix hands the code to the configured route', () => {
    assert.match(skill('delegate'), /A bug opens `atomic-skills:fix` first/);
    assert.match(skill('fix'), /delegate\.py route --role fix/);
  });
});
