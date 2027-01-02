#!/usr/bin/env node
/**
 * Write entries of a memory index (MEMORY.md) without touching anyone else's.
 *
 *   node scripts/memory-index.js set <MEMORY.md> '- [Title](file.md) — text'...
 *   node scripts/memory-index.js remove <MEMORY.md> <file.md>...
 *   node scripts/memory-index.js check <MEMORY.md>
 *
 * An entry is the line whose link points at a topic file, plus its indented
 * continuation. Every other byte stays. The file is replaced in one rename,
 * under a lock, so two sessions never lose each other's entries.
 *
 * Claude Code loads only the first 200 lines or 25 KB. A write that passes the
 * limit is refused, unless the index was already over it and the write shrinks
 * it. Exit: 0 done, 2 bad usage, 3 over the limit, 4 locked by another session.
 */
import {
  closeSync, existsSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const MAX_LINES = 200;
const MAX_BYTES = 25000;
const LOCK_WAIT_MS = 10000;
const LOCK_RETRY_MS = 25;
const USAGE =
  "usage: memory-index.js set <MEMORY.md> [--wait-ms <n>] '- [Title](file.md) — text'...\n" +
  '       memory-index.js remove <MEMORY.md> [--wait-ms <n>] <file.md>...\n' +
  '       memory-index.js check <MEMORY.md>';

class Refused extends Error {
  /** @param {number} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The topic file an index line links to, or null. @param {string} line */
function targetOf(line) {
  const match = /^\s*[-*] .*?\]\(([^)\s]+)\)/.exec(line);
  return match ? match[1].replace(/^\.\//, '') : null;
}

/** @param {string} text */
function measure(text) {
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  return { lines, bytes: Buffer.byteLength(text) };
}

/** @param {{lines: number, bytes: number}} size */
function isOver(size) {
  return size.lines > MAX_LINES || size.bytes > MAX_BYTES;
}

/** The five largest lines, the ones worth moving. @param {string} text */
function linesToMove(text) {
  return text
    .split('\n')
    .map((line, i) => ({ number: i + 1, bytes: Buffer.byteLength(line), line }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5)
    .map(({ number, bytes, line }) => `  line ${number} (${bytes} bytes): ${targetOf(line) ?? line.slice(0, 60)}`)
    .join('\n');
}

/** @param {string} text */
function overMessage(text) {
  const { lines, bytes } = measure(text);
  return (
    `${lines} of ${MAX_LINES} lines, ${bytes} of ${MAX_BYTES} bytes. ` +
    `Move the detail of these lines to their topic files and keep one short line each:\n${linesToMove(text)}`
  );
}

/** First and past-the-end line of the entry for `target`, or null. */
function findEntry(lines, target) {
  const starts = lines.flatMap((line, i) => (targetOf(line) === target ? [i] : []));
  if (starts.length > 1) throw new Refused(2, `${target} has ${starts.length} entries; leave one and try again`);
  if (!starts.length) return null;
  let end = starts[0] + 1;
  while (end < lines.length && /^\s+[^\s*-]/.test(lines[end])) end++;
  return { start: starts[0], end };
}

function setEntry(text, entry) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const found = findEntry(lines, targetOf(entry));
  if (found) {
    lines.splice(found.start, found.end - found.start, entry);
    return lines.join(eol);
  }
  let last = lines.findLastIndex((line) => targetOf(line) !== null);
  if (last >= 0) {
    last = findEntry(lines, targetOf(lines[last])).end - 1;
    lines.splice(last + 1, 0, entry);
    return lines.join(eol);
  }
  const body = text === '' ? `# Memory${eol}${eol}` : text.endsWith(eol) ? text : text + eol;
  return `${body}${entry}${eol}`;
}

function removeEntry(text, target) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const found = findEntry(lines, target.replace(/^\.\//, ''));
  if (!found) throw new Refused(2, `no entry links to ${target}`);
  lines.splice(found.start, found.end - found.start);
  return lines.join(eol);
}

/** @param {string} entry @param {string} folder */
function checkEntry(entry, folder) {
  if (/[\r\n]/.test(entry)) throw new Refused(2, 'an entry is one line');
  const target = targetOf(entry);
  if (!target) throw new Refused(2, `not an index entry: "${entry}". Use: - [Title](file.md) — text`);
  if (!existsSync(resolve(folder, target))) throw new Refused(2, `${target} does not exist next to the index`);
}

/** @param {string} lock */
function holderIsAlive(lock) {
  let pid;
  try {
    pid = Number(readFileSync(lock, 'utf8'));
  } catch {
    return false; // Released between the two calls: try to take it again.
  }
  // An empty lock was just created by a writer that has not put its pid yet.
  if (!pid) return Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0) < LOCK_WAIT_MS;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** @param {string} lock @param {number} waitMs */
async function takeLock(lock, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (!holderIsAlive(lock)) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) throw new Refused(4, `another session is writing this index (${lock}); try again`);
    await sleep(LOCK_RETRY_MS);
  }
}

/** True while the lock holds this process: two takeovers of a dead lock can cross. */
function isOurs(lock) {
  try {
    return readFileSync(lock, 'utf8') === String(process.pid);
  } catch {
    return false;
  }
}

/** Refuse a result over the limit, unless it is a step back towards it. */
function assertFits(before, after) {
  const was = measure(before);
  const is = measure(after);
  if (!isOver(is)) return;
  const shrinks = is.bytes < was.bytes && is.lines <= was.lines;
  if (isOver(was) && shrinks) {
    process.stderr.write(`still over the limit: ${overMessage(after)}\n`);
    return;
  }
  throw new Refused(3, `nothing was written, the index would pass the limit: ${overMessage(after)}`);
}

/** @param {string} file @param {number} waitMs @param {(text: string) => string} change */
async function rewrite(file, waitMs, change) {
  const path = existsSync(file) ? realpathSync(file) : resolve(file);
  const lock = `${path}.lock`;
  await takeLock(lock, waitMs);
  const temporary = join(dirname(path), `.memory-index.${process.pid}.tmp`);
  try {
    const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const after = change(before);
    assertFits(before, after);
    const mode = existsSync(path) ? statSync(path).mode : 0o644;
    writeFileSync(temporary, after, { mode });
    if (!isOurs(lock)) throw new Refused(4, 'another session took the lock; nothing was written, try again');
    renameSync(temporary, path);
    const { lines, bytes } = measure(after);
    process.stdout.write(`${file}: ${lines} of ${MAX_LINES} lines, ${bytes} of ${MAX_BYTES} bytes\n`);
  } finally {
    rmSync(temporary, { force: true });
    if (isOurs(lock)) rmSync(lock, { force: true });
  }
}

/** @param {string} file */
function check(file) {
  if (!existsSync(file)) throw new Refused(2, `${file} does not exist`);
  const text = readFileSync(file, 'utf8');
  if (isOver(measure(text))) throw new Refused(3, overMessage(text));
  const { lines, bytes } = measure(text);
  process.stdout.write(`${file}: ${lines} of ${MAX_LINES} lines, ${bytes} of ${MAX_BYTES} bytes\n`);
}

/** @param {string[]} argv */
function takeWait(argv) {
  const at = argv.indexOf('--wait-ms');
  if (at < 0) return { waitMs: LOCK_WAIT_MS, rest: argv };
  const waitMs = Number(argv[at + 1]);
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Refused(2, USAGE);
  return { waitMs, rest: [...argv.slice(0, at), ...argv.slice(at + 2)] };
}

/** @param {string[]} argv */
async function main(argv) {
  const { waitMs, rest } = takeWait(argv);
  const [verb, file, ...items] = rest;
  if (verb === 'check' && file && !items.length) return check(file);
  if (!['set', 'remove'].includes(verb) || !file || !items.length) throw new Refused(2, USAGE);
  if (verb === 'remove') return rewrite(file, waitMs, (text) => items.reduce(removeEntry, text));
  for (const entry of items) checkEntry(entry, dirname(file));
  return rewrite(file, waitMs, (text) => items.reduce(setEntry, text));
}

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`memory-index: ${err.message}\n`);
  process.exitCode = err instanceof Refused ? err.code : 1;
});
