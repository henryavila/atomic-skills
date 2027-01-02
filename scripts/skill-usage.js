#!/usr/bin/env node
/**
 * The local log of skill use: which skill ran, when it started and how it ended.
 *
 *   node scripts/skill-usage.js start <skill> [agent]     prints the id of this use
 *   node scripts/skill-usage.js end <id> <done|stopped|failed>
 *   node scripts/skill-usage.js report
 *
 * It lives in ~/.atomic-skills/skill-usage.jsonl and never leaves the machine.
 * It holds no argument and no text of the conversation.
 * ATOMIC_SKILLS_NO_USAGE_LOG=1 turns it off. Exit: 0 done, 2 bad usage.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const RESULTS = ['done', 'stopped', 'failed'];
const SESSION_ENV = [
  'ATOMIC_SKILLS_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'GROK_SESSION_ID', 'OPENCODE_SESSION_ID',
];
const LOG = join(process.env.ATOMIC_SKILLS_HOME || join(homedir(), '.atomic-skills'), 'skill-usage.jsonl');
const USAGE = `usage: skill-usage.js start <skill> [agent] | end <id> <${RESULTS.join('|')}> | report`;

/** @typedef {{event: string, id: string, skill: string, at: string, result?: string, duration_s?: number}} Entry */

/** @returns {Entry[]} */
function readLog() {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      return []; // a line cut by a full disk or a killed process
    }
  });
}

/** @param {object} entry */
function append(entry) {
  mkdirSync(dirname(LOG), { recursive: true });
  appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

/** @param {string} message @returns {never} */
function refuse(message) {
  console.error(`skill-usage: ${message}`);
  process.exit(2);
}

function repository() {
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  return common.status === 0 ? basename(dirname(common.stdout.trim())) : null;
}

/** @param {string} skill @param {string} [agent] */
function start(skill, agent) {
  if (!/^[a-z][a-z0-9-]*$/.test(skill || '')) refuse(USAGE);
  const id = randomBytes(6).toString('hex');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const session = SESSION_ENV.map((name) => process.env[name]).find(Boolean) ?? null;
  append({
    event: 'start', id, skill, agent: agent ?? null, at: new Date().toISOString(),
    session, repo: repository(), version: pkg.version,
  });
  console.log(id);
}

/** @param {string} id @param {string} result */
function end(id, result) {
  if (!RESULTS.includes(result)) refuse(USAGE);
  const entries = readLog().filter((entry) => entry.id === id);
  const started = entries.find((entry) => entry.event === 'start');
  if (!started) refuse(`no skill started with the id ${id}`);
  if (entries.some((entry) => entry.event === 'end')) refuse(`${id} already ended`);
  const now = new Date();
  append({
    event: 'end', id, skill: started.skill, at: now.toISOString(), result,
    duration_s: Math.max(0, Math.round((now.getTime() - Date.parse(started.at)) / 1000)),
  });
}

function report() {
  /** @type {Map<string, {started: number, ends: Entry[]}>} */
  const skills = new Map();
  for (const entry of readLog()) {
    const row = skills.get(entry.skill) ?? { started: 0, ends: [] };
    if (entry.event === 'start') row.started += 1;
    else row.ends.push(entry);
    skills.set(entry.skill, row);
  }
  for (const [skill, { started, ends }] of [...skills].sort(([a], [b]) => a.localeCompare(b))) {
    const counts = RESULTS.map((word) => `${word} ${ends.filter((entry) => entry.result === word).length}`).join(', ');
    const times = ends.map((entry) => entry.duration_s ?? 0).sort((a, b) => a - b);
    const median = times.length ? `${times[Math.floor(times.length / 2)]}s` : 'n/a';
    console.log(`${skill}: ${started} started; ${counts}; no end ${started - ends.length}; median ${median}`);
  }
}

const [command, first, second] = process.argv.slice(2);
if (command === 'report') report();
else if (process.env.ATOMIC_SKILLS_NO_USAGE_LOG) process.exit(0);
else if (command === 'start') start(first, second);
else if (command === 'end') end(first, second);
else refuse(USAGE);
