// One throwaway repository with a workstream, the fake executors and a fake `gh`.
import { strict as assert } from 'node:assert';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { initGitRepo, makeFakeBin, readLogRecords, runDelegate } from './delegate-runner-kit.js';

const GH = `#!/usr/bin/env node
if (process.argv.slice(2, 4).join(' ') !== 'pr list') process.exit(1);
console.log(process.env.FAKE_GH_LIST_JSON || '[]');
`;
export const REVIEWED = 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n';

export function workstreamKit(prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const repo = join(root, 'repo');
  for (const name of ['repo', 'atomic-home', 'empty-home']) mkdirSync(join(root, name));
  initGitRepo(repo);
  const gh = join(root, 'fake-gh');
  writeFileSync(gh, GH);
  chmodSync(gh, 0o755);
  const env = {
    PATH: `${makeFakeBin(root).binDir}:${process.env.PATH}`,
    HOME: join(root, 'empty-home'),
    ATOMIC_SKILLS_HOME: join(root, 'atomic-home'),
    DELEGATE_GH: gh,
    DELEGATE_PEAK_WINDOWS: '',
    DELEGATE_GATE_QUIET_WAIT_S: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    FAKE_STDOUT: REVIEWED,
    FAKE_LAST_MESSAGE: REVIEWED,
  };
  const folder = join(repo, '.atomic-skills', 'workstreams', 'WS');

  const run = (args, extra = {}) => runDelegate(args, { ...env, ...extra }, repo);
  const ws = (args, extra) => run(['workstream', ...args], extra);
  function ok(args, extra) {
    const res = ws(args, extra);
    assert.equal(res.status, 0, `${args.join(' ')}\n${res.stderr || res.stdout}`);
    return res;
  }
  function file(name, text) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }
  return {
    root, repo, env, folder, run, ws, ok, file,
    init: (extra = []) => ok(['init', 'WS', '--goal', 'ship it', '--done-when', 'tests pass',
      '--home', repo, '--integration-ref', 'main', ...extra]),
    addCard: (id, extra = []) => ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review', '--gate', 'true',
      '--branch', `feat/${id}`, '--worktree', join(root, `wt-${id}`),
      '--card', file(`${id}.md`, `# card ${id}\nDo the work.\n`),
      '--review-card', file(`${id}.review.md`, '# Review\nRead `git diff {{DIFF_RANGE}}`\n'), ...extra]),
    say: (text) => JSON.parse(ok(['say', '--text', text, '--json']).stdout).id,
    status: (extra) => JSON.parse(ok(['status', '--json'], extra).stdout),
    next: () => JSON.parse(ok(['next', '--json']).stdout),
    events: (type) => readdirSync(join(folder, 'events')).sort()
      .map((name) => JSON.parse(readFileSync(join(folder, 'events', name), 'utf8')))
      .filter((event) => !type || event.type === type),
    steps(configs) {
      const dir = mkdtempSync(join(root, 'seq-'));
      configs.forEach((cfg, index) => writeFileSync(join(dir, `step_${index}.json`), JSON.stringify(cfg)));
      return { FAKE_SEQ_DIR: dir };
    },
    records: (kind) => (existsSync(join(env.ATOMIC_SKILLS_HOME, 'delegate', 'runs.jsonl'))
      ? readLogRecords(env.ATOMIC_SKILLS_HOME).filter((rec) => rec.kind === kind) : []),
    clean: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}
