import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSkills } from '../src/install.js';
import { readManifest } from '../src/manifest.js';
import { main } from '../scripts/verify-installed-runtime.js';
import { REPO_ROOT, captureOutput } from './helpers/cli-project.js';

const SKILLS_DIR = join(REPO_ROOT, 'skills');
const META_DIR = join(REPO_ROOT, 'meta');

describe('verify-installed-runtime CLI', () => {
  let tempDir;
  let installDir;
  let workDir;
  let previousHome;
  let previousSkipGrok;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'installed-runtime-cli-'));
    installDir = join(tempDir, 'install');
    workDir = join(tempDir, 'work');
    mkdirSync(installDir);
    mkdirSync(workDir);
    previousHome = process.env.HOME;
    previousSkipGrok = process.env.ATOMIC_SKILLS_SKIP_GROK_HOST;
    process.env.HOME = join(tempDir, 'home');
    process.env.ATOMIC_SKILLS_SKIP_GROK_HOST = '1';
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousSkipGrok === undefined) delete process.env.ATOMIC_SKILLS_SKIP_GROK_HOST;
    else process.env.ATOMIC_SKILLS_SKIP_GROK_HOST = previousSkipGrok;
    rmSync(tempDir, { recursive: true, force: true });
  });

  function install() {
    installSkills(installDir, {
      language: 'en', ides: ['codex'], skillsDir: SKILLS_DIR, metaDir: META_DIR, scope: 'project',
    });
    return Object.keys(readManifest(installDir).files).find((path) => path.endsWith('.md'));
  }

  function run(args) {
    const output = captureOutput();
    const code = main({ args, cwd: workDir, out: output.out });
    return { code, stdout: output.stdout(), stderr: output.stderr() };
  }

  it('prints the usage on --help', () => {
    const result = run(['--help']);

    assert.equal(result.code, 0);
    assert.match(result.stdout, /^Usage: node scripts\/verify-installed-runtime\.js /);
  });

  it('exits 2 on an unknown argument', () => {
    const result = run(['--bogus']);

    assert.equal(result.code, 2);
    assert.equal(result.stderr, 'unknown argument: --bogus');
  });

  it('has nothing to verify when the directory holds no install', () => {
    const result = run([]);

    assert.equal(result.code, 0);
    assert.equal(
      result.stdout,
      'No project-scope install under cwd — nothing to verify (pass --include-user for $HOME).',
    );
  });

  it('reports an intact install as OK', () => {
    install();

    const result = run(['--base', installDir, '--scope', 'project']);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^\\[project\\] ${installDir}: OK \\(`));
  });

  it('reports drift and names the changed file', () => {
    const changed = install();
    writeFileSync(join(installDir, changed), `${readFileSync(join(installDir, changed), 'utf8')}\n# local edit\n`);

    const result = run(['--base', installDir, '--scope', 'project']);

    assert.equal(result.code, 1);
    assert.match(result.stdout, new RegExp(`^\\[project\\] ${installDir}: DRIFT \\(`));
    assert.match(result.stderr, new RegExp(`^ {2}(modified|preserved) +${changed.replace(/[.]/g, '\\.')}$`, 'm'));
  });

  it('exits 1 when the base has no manifest', () => {
    const result = run(['--base', installDir, '--scope', 'project']);

    assert.equal(result.code, 1);
    assert.equal(result.stderr, `${installDir}: no manifest`);
  });

  it('restores a missing file on --repair', () => {
    const removed = install();
    const original = readFileSync(join(installDir, removed), 'utf8');
    unlinkSync(join(installDir, removed));

    const result = run(['--repair', '--base', installDir, '--scope', 'project']);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `Repaired 1 path(s) at ${installDir}`);
    assert.equal(existsSync(join(installDir, removed)), true);
    assert.equal(readFileSync(join(installDir, removed), 'utf8'), original);
  });

  it('skips a locally modified file on --repair without --force-modified', () => {
    const changed = install();
    const edited = `${readFileSync(join(installDir, changed), 'utf8')}\n# local edit\n`;
    writeFileSync(join(installDir, changed), edited);

    const result = run(['--repair', '--base', installDir, '--scope', 'project']);

    assert.equal(result.code, 1);
    assert.match(result.stdout, /; skipped 1$/m);
    assert.match(result.stdout, new RegExp(`^ {2}skip ${changed.replace(/[.]/g, '\\.')} \\((modified|preserved)\\): local modification; pass --force-modified$`, 'm'));
    assert.match(result.stderr, /^Still drifted after repair: /);
    assert.equal(readFileSync(join(installDir, changed), 'utf8'), edited);
  });
});
