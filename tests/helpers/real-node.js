import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Put the Node that runs this suite, with its npm and npx, first on PATH.
 *
 * Tests start children with a temporary HOME. The `node` of a version manager
 * is often a launcher that reads its settings from HOME, so there it fails
 * ("node is not available"). The folder holds only these links: the folder of
 * the real binary may carry other tools, which must not hide the ones on PATH.
 */
export function useRunningNode(env = process.env) {
  if (process.platform === 'win32') return env;
  const dir = mkdtempSync(join(tmpdir(), 'atomic-skills-node-'));
  symlinkSync(process.execPath, join(dir, 'node'));
  for (const name of ['npm', 'npx']) {
    const beside = join(dirname(process.execPath), name);
    if (existsSync(beside)) symlinkSync(beside, join(dir, name));
  }
  env.PATH = [dir, env.PATH].filter(Boolean).join(delimiter);
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  return env;
}
