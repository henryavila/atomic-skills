/**
 * scripts/memory-index.js: writes only its own entries of a MEMORY.md, in one
 * atomic step, and never lets the index pass the size Claude Code loads.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, lstatSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/memory-index.js');

let dir;
let index;

function topic(...names) {
  for (const name of names) writeFileSync(join(dir, name), `# ${name}\n`);
}

function run(...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

const read = () => readFileSync(index, 'utf8');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'as-memory-index-'));
  index = join(dir, 'MEMORY.md');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('memory-index set', () => {
  it('creates the index, then adds and replaces only its own line', () => {
    topic('a.md', 'b.md');
    assert.equal(run('set', index, '- [A](a.md) — first').code, 0);
    assert.equal(run('set', index, '- [B](b.md) — second').code, 0);
    assert.equal(run('set', index, '- [A2](a.md) — changed').code, 0);
    assert.equal(read(), '# Memory\n\n- [A2](a.md) — changed\n- [B](b.md) — second\n');
  });

  it('keeps every other byte: text, blank lines, CRLF and no final newline', () => {
    topic('a.md', 'b.md');
    writeFileSync(index, '# Notes\r\n\r\nkeep  me\r\n- [A](a.md) — old\r\n\r\ntail');
    run('set', index, '- [A](a.md) — new');
    assert.equal(read(), '# Notes\r\n\r\nkeep  me\r\n- [A](a.md) — new\r\n\r\ntail');
    run('set', index, '- [B](b.md) — b');
    assert.equal(read(), '# Notes\r\n\r\nkeep  me\r\n- [A](a.md) — new\r\n- [B](b.md) — b\r\n\r\ntail');
  });

  it('replaces the indented continuation of its own entry', () => {
    topic('a.md');
    writeFileSync(index, '- [A](a.md) — old\n  more of it\n- plain line\n');
    run('set', index, '- [A](a.md) — new');
    assert.equal(read(), '- [A](a.md) — new\n- plain line\n');
  });

  it('takes several entries at once, or none of them', () => {
    topic('a.md');
    writeFileSync(index, '# M\n');
    const { code, err } = run('set', index, '- [A](a.md) — a', '- [X](missing.md) — x');
    assert.equal(code, 2);
    assert.match(err, /missing\.md/);
    assert.equal(read(), '# M\n');
  });

  it('refuses an entry without a link, with a line break, or a duplicated target', () => {
    topic('a.md');
    for (const entry of ['- just text', '- [A](a.md) — a\n- other', '[A](a.md)']) {
      assert.equal(run('set', index, entry).code, 2, entry);
    }
    writeFileSync(index, '- [A](a.md) — one\n- [A](a.md) — two\n');
    const { code, err } = run('set', index, '- [A](a.md) — three');
    assert.equal(code, 2);
    assert.match(err, /a\.md.*2 entries/);
  });

  it('writes through a symbolic link and leaves no temporary file', () => {
    topic('a.md');
    writeFileSync(join(dir, 'real.md'), '# M\n');
    symlinkSync('real.md', index);
    assert.equal(run('set', index, '- [A](a.md) — a').code, 0);
    assert.ok(lstatSync(index).isSymbolicLink());
    assert.match(readFileSync(join(dir, 'real.md'), 'utf8'), /\[A\]\(a\.md\)/);
    assert.deepEqual(readdirSync(dir).sort(), ['MEMORY.md', 'a.md', 'real.md']);
  });

  it('loses no entry when many sessions write at once', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `t${i}.md`);
    topic(...names);
    const codes = await Promise.all(names.map((name) => new Promise((resolve) => {
      spawn(process.execPath, [SCRIPT, 'set', index, `- [${name}](${name}) — x`]).on('close', resolve);
    })));
    assert.deepEqual(codes, names.map(() => 0));
    for (const name of names) assert.match(read(), new RegExp(`\\(${name}\\)`));
  });

  it('takes over the lock of a process that died, and waits for a live one', () => {
    topic('a.md');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    writeFileSync(`${index}.lock`, String(dead));
    assert.equal(run('set', index, '- [A](a.md) — a').code, 0);
    writeFileSync(`${index}.lock`, String(process.pid));
    const { code, err } = run('set', index, '--wait-ms', '50', '- [A](a.md) — b');
    assert.equal(code, 4);
    assert.match(err, /another session/);
    assert.ok(existsSync(`${index}.lock`), 'the lock of the live process stays');
  });
});

describe('memory-index limits', () => {
  const big = (name, size) => `- [${name}](${name}.md) — ${'x'.repeat(size)}`;

  it('refuses to pass 25000 bytes and names the lines to move', () => {
    topic('a.md', 'b.md', 'c.md');
    writeFileSync(index, `# M\n${big('a', 20000)}\n${big('b', 4000)}\n`);
    const before = read();
    const { code, err } = run('set', index, big('c', 2000));
    assert.equal(code, 3);
    assert.match(err, /25000/);
    assert.match(err, /line 2.*a\.md/);
    assert.equal(read(), before);
  });

  it('counts bytes, not characters', () => {
    topic('a.md');
    assert.equal(run('set', index, `- [A](a.md) — ${'é'.repeat(13000)}`).code, 3);
  });

  it('refuses to pass 200 lines', () => {
    topic('a.md');
    writeFileSync(index, `${'line\n'.repeat(200)}`);
    assert.equal(run('set', index, '- [A](a.md) — a').code, 3);
  });

  it('an index already over the limit still accepts a write that shrinks it', () => {
    topic('a.md', 'b.md');
    writeFileSync(index, `# M\n${big('a', 30000)}\n${big('b', 1000)}\n`);
    const shrink = run('set', index, big('a', 26000));
    assert.equal(shrink.code, 0);
    assert.match(shrink.err, /still over/);
    assert.equal(run('set', index, big('b', 1500)).code, 3);
    assert.equal(run('remove', index, 'a.md').code, 0);
    assert.equal(read(), `# M\n${big('b', 1000)}\n`);
  });
});

describe('memory-index remove and check', () => {
  it('remove takes only that entry and fails when it is not there', () => {
    writeFileSync(index, '# M\n- [A](a.md) — a\n  more\n- [B](b.md) — b\n');
    assert.equal(run('remove', index, 'a.md').code, 0);
    assert.equal(read(), '# M\n- [B](b.md) — b\n');
    assert.equal(run('remove', index, 'a.md').code, 2);
  });

  it('check reports size, and exits 3 over the limit without writing', () => {
    writeFileSync(index, '# M\n');
    const ok = run('check', index);
    assert.equal(ok.code, 0);
    assert.match(ok.out, /1 of 200 lines, 4 of 25000 bytes/);
    writeFileSync(index, 'x'.repeat(25001));
    assert.equal(run('check', index).code, 3);
  });

  it('bad usage exits 2', () => {
    assert.equal(run().code, 2);
    assert.equal(run('check', join(dir, 'none.md')).code, 2);
    assert.equal(run('set', index).code, 2);
  });
});

describe('the skills use the script', () => {
  it('save-and-push and init-memory write the index through it', () => {
    for (const skill of ['save-and-push', 'init-memory']) {
      const text = readFileSync(join(ROOT, `skills/core/${skill}.md`), 'utf8');
      assert.match(text, /scripts\/memory-index\.js/, skill);
      assert.match(text, /25000 bytes/, skill);
    }
  });
});
