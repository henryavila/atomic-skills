/**
 * OpenCode contract: OpenCode scans a skills source root recursively, but a
 * directory that contains SKILL.md is ONE skill and is never searched inside.
 * A namespace-root SKILL.md therefore hides every nested skill. The layout must
 * be `atomic-skills/<skill>/SKILL.md` with no `atomic-skills/SKILL.md`.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import { installSkills } from '../src/install.js';
import { getSkillPath, getNamespaceRootPath } from '../src/config.js';
import { computeSkillsFileSet } from '../src/providers/skills-file-set.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(__dirname, '..');
const SKILLS_DIR = join(ROOT, 'skills');
const META_DIR = join(ROOT, 'meta');

const CORE_SKILLS = Object.keys(
  parseYaml(readFileSync(join(META_DIR, 'catalog.yaml'), 'utf8')).core || {},
);

describe('OpenCode layout contract', () => {
  it('keeps skills nested under atomic-skills/ with no namespace root', () => {
    assert.equal(
      getSkillPath('opencode', 'fix'),
      '.opencode/skills/atomic-skills/fix/SKILL.md',
    );
    assert.equal(
      getNamespaceRootPath('opencode'),
      null,
      'a namespace-root SKILL.md makes OpenCode treat atomic-skills/ as one skill and hide the children',
    );
  });

  it('materializes every core skill for opencode without a namespace root', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'as-opencode-layout-'));
    try {
      installSkills(tempDir, {
        language: 'en',
        ides: ['opencode'],
        skillsDir: SKILLS_DIR,
        metaDir: META_DIR,
        scope: 'project',
      });

      assert.equal(
        existsSync(join(tempDir, '.opencode/skills/atomic-skills/SKILL.md')),
        false,
        'namespace root must not exist for opencode',
      );

      for (const skill of CORE_SKILLS) {
        const rel = getSkillPath('opencode', skill);
        const abs = join(tempDir, rel);
        assert.ok(existsSync(abs), `missing ${rel}`);
        const body = readFileSync(abs, 'utf8');
        assert.ok(body.startsWith('---\n'), `${skill} needs YAML frontmatter`);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('user scope writes real files under ~/.config/opencode/skills', () => {
    const paths = computeSkillsFileSet({
      language: 'en',
      ides: ['opencode'],
      skillsDir: SKILLS_DIR,
      metaDir: META_DIR,
      scope: 'user',
    }).map((f) => f.path);

    assert.ok(
      paths.includes('.config/opencode/skills/atomic-skills/fix/SKILL.md'),
      'skill body must land in OpenCode global source',
    );
    assert.ok(
      paths.some((p) => p.startsWith('.config/opencode/atomic-skills/_assets/')),
      'shared assets must land beside the global skills dir',
    );
    assert.equal(
      paths.some((p) => p.startsWith('.opencode/')),
      false,
      'user scope must not use the project path',
    );
    assert.equal(
      paths.includes('.config/opencode/skills/atomic-skills/SKILL.md'),
      false,
      'no namespace root under the global source',
    );
  });

  it('project scope keeps .opencode/skills', () => {
    const paths = computeSkillsFileSet({
      language: 'en',
      ides: ['opencode'],
      skillsDir: SKILLS_DIR,
      metaDir: META_DIR,
      scope: 'project',
    }).map((f) => f.path);

    assert.ok(paths.includes('.opencode/skills/atomic-skills/fix/SKILL.md'));
    assert.equal(paths.some((p) => p.startsWith('.config/')), false);
  });
});
