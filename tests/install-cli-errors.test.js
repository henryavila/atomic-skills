/**
 * Exit codes and messages of `atomic-skills install` that only the CLI shows.
 * Each case runs bin/cli.js in a throwaway HOME, so nothing touches the real one.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './helpers/cli-project.js';

const CLI = join(REPO_ROOT, 'bin', 'cli.js');

describe('install CLI errors and legacy cleanup', () => {
  let home;
  let workDir;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'install-cli-home-'));
    workDir = mkdtempSync(join(tmpdir(), 'install-cli-cwd-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  function install(args) {
    return spawnSync(process.execPath, [CLI, 'install', ...args], {
      cwd: workDir,
      encoding: 'utf8',
      env: {
        ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', ATOMIC_SKILLS_SKIP_GROK_HOST: '1',
      },
    });
  }

  function writeLegacyFile(relativePath, content) {
    const path = join(home, '.claude', 'skills', 'atomic-skills', relativePath);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
    return path;
  }

  it('exits 1 on an unknown IDE', () => {
    const result = install(['--yes', '--ide', 'nope']);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: Unknown IDE\(s\): nope\. Valid: /);
  });

  it('exits 1 when no IDE is detected and none is given', () => {
    const result = install(['--yes']);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: No IDEs detected\. Use --ide to specify\./);
  });

  it('removes a legacy orphan that carries the atomic-skills signature', () => {
    const orphan = writeLegacyFile('fix/SKILL.md', '---\nname: fix\n---\n# Fix\n');

    const result = install(['--yes', '--ide', 'claude-code', '--lang', 'en']);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Cleaning 1 legacy orphan file\(s\) at obsolete install path\(s\):/);
    assert.match(result.stdout, /- \.claude\/skills\/atomic-skills\/fix\/SKILL\.md/);
    assert.equal(existsSync(orphan), false);
  });

  it('keeps and lists a legacy file without the atomic-skills signature', () => {
    const userFile = writeLegacyFile('mine/notes.md', '# My own notes\n');

    const result = install(['--yes', '--ide', 'claude-code', '--lang', 'en']);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Preserved 1 file\(s\) at legacy path/);
    assert.match(result.stdout, /- \.claude\/skills\/atomic-skills\/mine\/notes\.md/);
    assert.equal(existsSync(userFile), true);
  });

  it('exits 1 with the reason when --project runs outside a git repository', () => {
    const result = install(['--yes', '--project', '--ide', 'claude-code']);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: \S/);
  });

  it('reports that there is nothing to repair', () => {
    const result = install(['--repair']);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No incomplete installer transaction found in user or project scope — nothing to repair\./);
  });
});
