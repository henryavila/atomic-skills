import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { installSkills } from '../src/install.js';
import { computeSkillsFileSet } from '../src/providers/skills-file-set.js';
import { isAtomicSkillsNamespaceLeftover } from '../src/legacy-orphans.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKILLS_DIR = join(ROOT, 'skills');
const META_DIR = join(ROOT, 'meta');
const RETIRED = ['debate', 'parallel-dispatch', 'parallel-dispatch-audit'];

const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/** Every text file under `path`, relative to the repository. */
function textFiles(path) {
  return readdirSync(join(ROOT, path), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(md|js|mjs|py|yaml|json|html|sh)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name).slice(ROOT.length + 1));
}

describe('retired skills', () => {
  it('have no body and no catalog entry', () => {
    const catalog = read('meta/catalog.yaml');
    for (const name of RETIRED) {
      assert.equal(existsSync(join(SKILLS_DIR, 'core', `${name}.md`)), false, name);
      assert.doesNotMatch(catalog, new RegExp(`^  ${name}:$`, 'm'));
    }
  });

  it('are named by no active skill, script, catalog or generated page', () => {
    const active = ['skills', 'scripts', 'src', 'meta', 'docs/skills', 'site/dist']
      .flatMap(textFiles)
      .filter((path) => path !== 'src/legacy-orphans.js')
      .concat('README.md');
    const gone = /parallel-dispatch|atomic-skills:debate|core\/debate\.md|skills\/debate/;
    assert.deepEqual(active.filter((path) => gone.test(read(path))), []);
  });
});

describe('brainstorm debate', () => {
  const plan = { language: 'en', ides: ['claude-code'], skillsDir: SKILLS_DIR, metaDir: META_DIR, scope: 'project' };

  it('routes the debate word to the same step the design flow runs', () => {
    const body = read('skills/core/brainstorm.md');
    const pointers = body.match(/skills\/shared\/debate-assets\/debate\.md/g) ?? [];
    assert.ok(pointers.length >= 2, 'the debate mode and step B1 both read the debate file');
    assert.match(body, /first word is exactly `debate`/);
  });

  it('installs the debate step as an asset, not as a command', () => {
    const files = new Map(computeSkillsFileSet(plan).map((file) => [file.path, file.content]));
    assert.equal(files.has('.claude/commands/atomic-skills/debate.md'), false);
    const debate = files.get('.claude/atomic-skills/_assets/debate.md');
    assert.ok(debate, 'debate.md must be installed beside roster.yaml');
    assert.match(debate, /NO SYNTHESIS WITHOUT INDEPENDENT VOICES/);
    assert.match(debate, /_assets\/roster\.yaml/);
    // The host fills the arguments only in a command body, never in a file the agent reads.
    assert.doesNotMatch(debate, /\$ARGUMENTS|\{\{/);
  });
});

describe('updating an install that still has the retired skills', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'as-retired-'));
    cpSync(SKILLS_DIR, join(dir, 'old/skills'), { recursive: true });
    cpSync(META_DIR, join(dir, 'old/meta'), { recursive: true });
    for (const name of RETIRED) {
      writeFileSync(join(dir, 'old/skills/core', `${name}.md`), `Old body of ${name}.\n`);
      appendFileSync(join(dir, 'old/meta/catalog.yaml'), `\n  ${name}:\n    name: ${name}\n    description: 'Old ${name}.'\n`);
    }
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const oldCommand = (name) => join(dir, 'home/.claude/commands/atomic-skills', `${name}.md`);

  function installFrom(skillsDir, metaDir) {
    return installSkills(join(dir, 'home'), {
      language: 'en', ides: ['claude-code'], skillsDir, metaDir, scope: 'project',
    });
  }

  it('deletes the files nobody changed and keeps the one the user edited', () => {
    cpSync(join(ROOT, 'package.json'), join(dir, 'home/package.json'));
    installFrom(join(dir, 'old/skills'), join(dir, 'old/meta'));
    for (const name of RETIRED) assert.ok(existsSync(oldCommand(name)), `${name} starts installed`);
    appendFileSync(oldCommand('debate'), '\nmy own note\n');

    installFrom(SKILLS_DIR, META_DIR);

    assert.equal(existsSync(oldCommand('parallel-dispatch')), false);
    assert.equal(existsSync(oldCommand('parallel-dispatch-audit')), false);
    assert.match(readFileSync(oldCommand('debate'), 'utf8'), /my own note/);
    assert.ok(existsSync(oldCommand('brainstorm')));
  });

  it('still recognizes a leftover of each retired skill as its own', () => {
    for (const name of RETIRED) {
      const rel = `.claude/commands/atomic-skills/${name}.md`;
      const file = join(dir, `${name}.md`);
      writeFileSync(file, `---\ndescription: 'Old ${name}.'\n---\n\nbody\n`);
      assert.equal(isAtomicSkillsNamespaceLeftover(file, rel, new Set(['fix'])), true, name);
    }
  });
});
