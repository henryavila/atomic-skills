import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  initGitRepo,
  makeFakeBin,
  readLogRecords,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

// Muse Spark never runs below `high`: a review runs at `xhigh`, every other
// role at `high`. OpenCode takes the level as a model variant, so the bare
// model name stays in the record and only the argv carries `#<level>`.
const MUSE = 'opencode-go/muse-spark-1.3-contributor';
const FLASH = 'opencode-go/deepseek-v4.1-flash';
const CLEAN = 'Reviewed the work; no findings.\nFINDINGS 0\n';

describe('delegate.py fixed reasoning level for Muse Spark', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let argvFile;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-variant-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    for (const dir of [atomicHome, join(root, 'empty-home'), repoDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    const { binDir } = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task VARIANT-1\nImplement feature X.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath, '# Review VARIANT-1\nReview the work.\n');
    argvFile = join(root, 'captured.argv.json');
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      FAKE_ARGV_FILE: argvFile,
      FAKE_STDOUT: CLEAN,
      FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function implementArgs(extra = []) {
    return ['run', '--id', 'V1', '--task', 'muse implement', '--role', 'implement',
      '--profile', 'muse', '--cwd', repoDir, '--card', cardPath,
      '--out', outDir, '--confirmed', ...extra];
  }

  function reviewArgs(extra = []) {
    return ['run', '--id', 'V2', '--task', 'muse review', '--role', 'review',
      '--profile', 'muse', '--author-family', 'deepseek',
      '--cwd', repoDir, '--card', reviewCardPath,
      '--out', outDir, '--confirmed', ...extra];
  }

  function modelArg() {
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    return argv[argv.indexOf('-m') + 1];
  }

  it('launches a Muse implement run at high', () => {
    const res = runDelegate(implementArgs(), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), `${MUSE}#high`);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.model, MUSE);
    assert.equal(rec.variant, 'high');
  });

  it('launches a Muse review at xhigh', () => {
    const res = runDelegate(reviewArgs(), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), `${MUSE}#xhigh`);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.role, 'review');
    assert.equal(rec.model, MUSE);
    assert.equal(rec.variant, 'xhigh');
  });

  it('keeps the bare model name for a Flash run and records no variant', () => {
    const res = runDelegate([
      'run', '--id', 'V3', '--task', 'flash implement', '--role', 'implement',
      '--profile', 'flash', '--cwd', repoDir, '--card', cardPath,
      '--out', outDir, '--confirmed',
    ], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), FLASH);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.model, FLASH);
    assert.equal('variant' in rec, false);
  });

  it('refuses a --model carrying a level on an OpenCode profile, before launch or record', () => {
    const res = runDelegate(implementArgs(['--model', `${MUSE}#low`]), baseEnv);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /the level of Muse is fixed \(xhigh to review, high otherwise\)/);
    assert.equal(existsSync(argvFile), false);
    assert.equal(existsSync(join(atomicHome, 'delegate', 'runs.jsonl')), false);
  });

  it('records the variant on a run refused before the executor starts', () => {
    const hugeCard = join(root, 'huge-card.md');
    writeFileSync(hugeCard, '# Task VARIANT-BIG\n' + 'x'.repeat(140 * 1024) + '\n');
    const res = runDelegate([
      'run', '--id', 'V4', '--task', 'muse implement', '--role', 'implement',
      '--profile', 'muse', '--cwd', repoDir, '--card', hugeCard,
      '--out', outDir, '--confirmed',
    ], baseEnv);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(existsSync(argvFile), false);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.failure, 'input_too_large');
    assert.equal(rec.model, MUSE);
    assert.equal(rec.variant, 'high');
  });
});
