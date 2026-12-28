import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A temp project root holding copies of the given repository paths. */
export function copyRepoPaths(relativePaths, prefix = 'cli-project-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  for (const relativePath of relativePaths) {
    cpSync(join(REPO_ROOT, relativePath), join(root, relativePath), { recursive: true });
  }
  return root;
}

/**
 * A console stand-in for a CLI's `out` option. Printing to the real stdout
 * inside a test child corrupts the reporter stream, so CLIs under test write here.
 */
export function captureOutput() {
  const logLines = [];
  const errorLines = [];
  return {
    out: {
      log: (...parts) => logLines.push(parts.join(' ')),
      error: (...parts) => errorLines.push(parts.join(' ')),
    },
    stdout: () => logLines.join('\n'),
    stderr: () => errorLines.join('\n'),
  };
}

/** A one-skill v0.2 catalog that passes the full validation `npm run validate-skills` runs. */
export const MINIMAL_CATALOG = `version: '0.2'

core:
  fix:
    name: fix
    title: 'Fix'
    description: 'Existing skill.'
    purpose: 'Existing skill.'
    when_to_use:
      - 'A bug'
    when_not_to_use:
      - 'A feature'
    examples:
      - command: '/atomic-skills:fix'
        description: 'Run'
    one_liner: 'Root cause diagnosis plus a TDD fix'
    emoji: '🔧'
    version_added: '1.0.0'
    schema_version: '0.2'
`;

/** A temp project with MINIMAL_CATALOG, the body of its one skill and a package.json. */
export function writeSkillProject({ catalog = MINIMAL_CATALOG, readme } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'skill-project-'));
  mkdirSync(join(root, 'meta'), { recursive: true });
  mkdirSync(join(root, 'skills', 'core'), { recursive: true });
  writeFileSync(join(root, 'meta', 'catalog.yaml'), catalog, 'utf8');
  writeFileSync(join(root, 'skills', 'core', 'fix.md'), 'Body.\n\n## Iron Law\n\nLAW.\n', 'utf8');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '2.0.0' }), 'utf8');
  if (readme !== undefined) writeFileSync(join(root, 'README.md'), readme, 'utf8');
  return root;
}
