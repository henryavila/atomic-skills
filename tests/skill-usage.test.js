import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeSkillsFileSet } from '../src/providers/skills-file-set.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('skill usage log', () => {
  let home;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'as-usage-')); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const run = (args, env = {}) => spawnSync(process.execPath, [join(ROOT, 'scripts/skill-usage.js'), ...args], {
    encoding: 'utf8', cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: home, ATOMIC_SKILLS_HOME: join(home, 'as'), ATOMIC_SKILLS_SESSION: 's-1', ...env },
  });
  const log = () => readFileSync(join(home, 'as', 'skill-usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  it('records the start, the end and the result of a skill under one id', () => {
    const started = run(['start', 'fix', 'claude-code']);
    assert.equal(started.status, 0, started.stderr);
    const id = started.stdout.trim();
    assert.equal(run(['end', id, 'done']).status, 0);
    const [first, last] = log();
    assert.deepEqual([first.event, first.skill, first.agent, first.session, first.id], ['start', 'fix', 'claude-code', 's-1', id]);
    assert.ok(first.version);
    assert.deepEqual([last.event, last.skill, last.result, last.id], ['end', 'fix', 'done', id]);
    assert.ok(last.duration_s >= 0);
  });

  it('refuses an unknown result, an unknown id and a second end', () => {
    const id = run(['start', 'fix']).stdout.trim();
    assert.equal(run(['end', id, 'great']).status, 2);
    assert.equal(run(['end', 'nope', 'done']).status, 2);
    assert.equal(run(['end', id, 'stopped']).status, 0);
    assert.equal(run(['end', id, 'done']).status, 2);
  });

  it('reports each skill with its results and the runs that never ended', () => {
    run(['end', run(['start', 'fix']).stdout.trim(), 'done']);
    run(['start', 'fix']);
    assert.match(run(['report']).stdout, /^fix: 2 started; done 1, stopped 0, failed 0; no end 1; median \d+s$/m);
  });

  it('writes nothing when the operator turned it off', () => {
    assert.equal(run(['start', 'fix'], { ATOMIC_SKILLS_NO_USAGE_LOG: '1' }).status, 0);
    assert.equal(existsSync(join(home, 'as')), false);
  });

  it('every installed skill of every agent says how to record its use', () => {
    const files = computeSkillsFileSet({ language: 'en', ides: ['claude-code', 'codex', 'opencode'],
      skillsDir: join(ROOT, 'skills'), metaDir: join(ROOT, 'meta'), scope: 'user' });
    const skills = files.filter((file) => file.source.startsWith('core/'));
    assert.ok(skills.length > 30);
    for (const file of skills) {
      const name = file.source.slice('core/'.length);
      assert.match(file.content, new RegExp(`skill-usage\\.js.{1,6}start ${name} `), file.path);
    }
    for (const file of files.filter((entry) => entry.source.startsWith('_assets/'))) {
      assert.doesNotMatch(file.content, /^> Local usage log/m, file.path);
    }
  });
});
