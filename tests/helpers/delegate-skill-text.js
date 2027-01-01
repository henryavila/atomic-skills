import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILLS = join(dirname(fileURLToPath(import.meta.url)), '../../skills');
const ASSETS = join(SKILLS, 'shared/delegate-assets');

/** The delegate skill with its reference files: a rule may live in any of them. */
export function delegateSkillText() {
  const references = readdirSync(ASSETS).filter(name => /^delegate-.*\.md$/.test(name)).sort();
  return [join(SKILLS, 'core/delegate.md'), ...references.map(name => join(ASSETS, name))]
    .map(path => readFileSync(path, 'utf8')).join('\n');
}
