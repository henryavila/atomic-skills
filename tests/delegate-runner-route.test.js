import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  makeFakeBin,
  runDelegate,
} from './helpers/delegate-runner-kit.js';
import { delegateSkillText } from './helpers/delegate-skill-text.js';

const FLASH = 'opencode-go/deepseek-v4.1-flash';
const HY4 = 'opencode-go/hy4-flash';
const SAVANT = 'opencode-go/subq-savant-1.4-free';
const MUSE = 'opencode-go/muse-spark-1.3-contributor';
const CODEX = 'gpt-6.1-sol';
const AGY_REVIEW = 'gemini-4-hydrogen-xhigh';

describe('delegate.py route and availability', () => {
  let root;
  let atomicHome;
  let baseEnv;
  let n;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-route-')));
    atomicHome = join(root, 'atomic-home');
    mkdirSync(join(atomicHome, 'delegate'), { recursive: true });
    mkdirSync(join(root, 'empty-home'), { recursive: true });
    const fakes = makeFakeBin(root, ['opencode', 'codex', 'agy', 'claude']);
    n = 0;
    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_NO_FALLBACK_PATHS: '1',
      DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_OPENCODE_MODEL: undefined,
      DELEGATE_COOLDOWN_CODEX: undefined,
      DELEGATE_COOLDOWN_AGY: undefined,
      DELEGATE_COOLDOWN_OPENCODE: undefined,
      TZ: 'UTC',
      DELEGATE_NOW: '2026-11-20T15:00:00Z',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(executor, model, completed, failure, errText) {
    const rec = { kind: 'run', id: `T${n}`, role: 'review', executor, model, completed, failure,
      started: completed, duration_s: 1 };
    if (errText !== undefined) {
      rec.stderr = join(root, `run-${n}.err`);
      writeFileSync(rec.stderr, errText);
    }
    n += 1;
    return rec;
  }
  function writeLog(records) {
    writeFileSync(join(atomicHome, 'delegate', 'runs.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  function route(args = [], env = {}) {
    const res = runDelegate(['route', '--role', 'implement', '--json', ...args], { ...baseEnv, ...env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  it('with no log every profile is usable and the routes are the fixed ones', () => {
    const out = route();
    assert.deepEqual(out.route, ['hy4-flash', 'flash', 'savant', 'codex', 'agy']);
    assert.deepEqual(out.review_routes, {
      tencent: ['flash-review', 'savant-review', 'codex-review', 'agy-review', 'agy-sonnet-review'],
      deepseek: ['hy4-flash-review', 'savant-review', 'codex-review', 'agy-review', 'agy-sonnet-review'],
      subquadratic: ['hy4-flash-review', 'flash-review', 'codex-review', 'agy-review', 'agy-sonnet-review'],
      meta: ['codex-review', 'agy-review', 'agy-sonnet-review'],
      openai: ['agy-review', 'agy-sonnet-review'],
      gemini: ['codex-review', 'agy-sonnet-review'],
    });
    // No default route names Muse, Argon or a cheap reviewer.
    for (const profiles of [out.route, ...Object.values(out.review_routes)]) {
      for (const banned of ['muse', 'muse-review', 'agy-argon', 'agy-argon-review', 'claude-review',
        'claude-haiku-review']) {
        assert.ok(!profiles.includes(banned), `${banned} in ${profiles}`);
      }
    }
    assert.equal(out.cheap_reviewer, 'claude-haiku-review');
    assert.equal(out.risk, 'normal');
    assert.deepEqual(out.not_by_default.profiles, ['muse', 'muse-review']);
    assert.match(out.not_by_default.warning, /Meta trains on the prompts/);
    assert.deepEqual(out.warnings, []);
    assert.equal(out.peak, false);
    for (const name of ['hy4-flash', 'hy4-flash-review', 'flash', 'flash-review', 'savant',
      'savant-review', 'muse', 'muse-review', 'codex', 'codex-review', 'agy', 'agy-review']) {
      assert.equal(out.profiles[name].found, true, name);
      assert.equal(out.profiles[name].cooling_until, null, name);
    }
    assert.equal(out.profiles.codex.slots_free, 1);
  });

  it('Hy4 flash leads every role with Flash and Savant behind it: peak hours change no route', () => {
    const expected = ['hy4-flash', 'flash', 'savant', 'codex', 'agy'];
    const peakEnv = { DELEGATE_PEAK_WINDOWS: '01:00-04:00,06:00-10:00', DELEGATE_NOW: '2026-11-27T08:00:00Z' };
    const friday = route([], peakEnv);
    assert.deepEqual(friday.route, expected);
    assert.equal(friday.peak, true);
    assert.deepEqual(route(['--open-design'], peakEnv).route, expected);
    for (const role of ['mechanical', 'test', 'fix']) {
      const res = runDelegate(['route', '--role', role, '--json'], { ...baseEnv, ...peakEnv });
      assert.deepEqual(JSON.parse(res.stdout).route, expected, role);
    }
    const saturday = route([], { ...peakEnv, DELEGATE_NOW: '2026-11-28T08:00:00Z' });
    assert.deepEqual(saturday.route, expected);
    assert.equal(saturday.peak, false);
    // Sunday 22:00 in GMT-3 is Monday 01:00 UTC: the first peak of the week.
    assert.equal(route([], { ...peakEnv, DELEGATE_NOW: '2026-11-30T01:00:00Z' }).peak, true);
    // Friday 07:00 in GMT-3 is 10:00 UTC: the last peak of the week has ended.
    assert.equal(route([], { ...peakEnv, DELEGATE_NOW: '2026-11-27T10:00:00Z' }).peak, false);
  });

  it('the plain output says peak changes nothing, names the cheap reviewer and warns about Muse', () => {
    const peakEnv = { ...baseEnv, DELEGATE_PEAK_WINDOWS: '01:00-04:00,06:00-10:00' };
    const inPeak = runDelegate(['route', '--role', 'implement'], { ...peakEnv, DELEGATE_NOW: '2026-11-27T08:00:00Z' });
    assert.equal(inPeak.status, 0, inPeak.stderr);
    const lines = inPeak.stdout.split('\n');
    assert.equal(lines[0], 'route: hy4-flash,flash,savant,codex,agy');
    assert.equal(lines[1], 'review class: logic');
    assert.equal(lines[2], 'peak: DeepSeek peak hours, Flash costs double now; the route does not change');
    assert.match(inPeak.stdout, /^review route after hy4-flash \(tencent\): flash-review,savant-review,codex-review,agy-review,agy-sonnet-review$/m);
    assert.match(inPeak.stdout, /^review route after flash \(deepseek\): hy4-flash-review,savant-review,codex-review,agy-review,agy-sonnet-review$/m);
    assert.match(inPeak.stdout, /^review route after savant \(subquadratic\): hy4-flash-review,flash-review,codex-review,agy-review,agy-sonnet-review$/m);
    assert.match(inPeak.stdout, /^cheap reviewer \(normal risk, anthropic orchestrator\): claude-haiku-review, only when every reviewer above is out of quota, one reviewer only/m);
    assert.match(inPeak.stdout, /^not by default: Muse Spark \(muse, muse-review\) is never used by default: its measured quality is low .* and Meta trains on the prompts and answers sent to it$/m);
    assert.doesNotMatch(inPeak.stdout, /after muse/);
    const offPeak = runDelegate(['route', '--role', 'implement'], { ...peakEnv, DELEGATE_NOW: '2026-11-27T12:00:00Z' });
    assert.doesNotMatch(offPeak.stdout, /^peak:/m);
  });

  it('a muse under a provider limit changes no route, since no route names it', () => {
    writeLog([run('opencode', 'opencode-go/muse-spark-1.3-contributor', '2026-11-27T07:30:00+00:00', 'provider_limit', 'rate limit')]);
    const out = route([], { DELEGATE_PEAK_WINDOWS: '01:00-04:00,06:00-10:00', DELEGATE_NOW: '2026-11-27T08:00:00Z' });
    assert.deepEqual(out.route, ['hy4-flash', 'flash', 'savant', 'codex', 'agy']);
    assert.deepEqual(out.review_routes.deepseek,
      ['hy4-flash-review', 'savant-review', 'codex-review', 'agy-review', 'agy-sonnet-review']);
    assert.notEqual(out.profiles.muse.cooling_until, null);
  });

  it('the risk of the card picks the cheap reviewer: Sonnet for high risk, Haiku otherwise', () => {
    assert.equal(route(['--risk', 'high']).cheap_reviewer, 'claude-review');
    assert.equal(route(['--risk', 'normal']).cheap_reviewer, 'claude-haiku-review');
    const open = route(['--open-design']);
    assert.equal(open.risk, 'high');
    assert.equal(open.cheap_reviewer, 'claude-review');
    // Another orchestrator family has no cheap reviewer: the review waits.
    const codex = route(['--orchestrator-family', 'openai']);
    assert.equal(codex.cheap_reviewer, null);
    const text = runDelegate(['route', '--role', 'implement', '--orchestrator-family', 'gemini'], baseEnv);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^cheap reviewer: none for a gemini orchestrator; a review with no reviewer waits as review_pending$/m);
  });

  it('--open-design and the mechanical role use their own fixed routes', () => {
    assert.deepEqual(route(['--open-design']).route, ['hy4-flash', 'flash', 'savant', 'codex', 'agy']);
    assert.deepEqual(route(['--open-design']).review_routes.tencent.slice(0, 3),
      ['flash-review', 'savant-review', 'codex-review']);
    const res = runDelegate(['route', '--role', 'mechanical', '--json'], baseEnv);
    assert.deepEqual(JSON.parse(res.stdout).route, ['hy4-flash', 'flash', 'savant', 'codex', 'agy']);
    const unknown = runDelegate(['route', '--role', 'nobody'], baseEnv);
    assert.notEqual(unknown.status, 0);
  });

  it('reads the Codex reset time as local wall-clock time after the limit', () => {
    writeLog([run('codex', CODEX, '2026-11-20T14:00:00+00:00', 'provider_limit',
      'ERROR: You’ve hit your usage limit. Upgrade to Pro, or try again at 5:51 PM.\n')]);
    const out = route();
    assert.equal(out.profiles['codex-review'].cooling_until, '2026-11-20T17:51:00+00:00');
    assert.equal(out.profiles.codex.cooling_until, '2026-11-20T17:51:00+00:00');
    assert.equal(out.profiles.codex.reset_source, 'provider');
    assert.deepEqual(out.route, ['hy4-flash', 'flash', 'savant', 'agy', 'codex']);
    assert.deepEqual(out.review_routes.deepseek,
      ['hy4-flash-review', 'savant-review', 'agy-review', 'agy-sonnet-review', 'codex-review']);
    assert.deepEqual(out.review_routes.gemini, ['agy-sonnet-review', 'codex-review']);
    assert.deepEqual(out.warnings, []);
    // The printed order puts the limited codex-review last.
    const text = runDelegate(['route', '--role', 'implement'], baseEnv);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout,
      /^review route after flash \(deepseek\): hy4-flash-review,savant-review,agy-review,agy-sonnet-review,codex-review$/m);
  });

  it('honours the machine time zone and rolls a past clock time to the next day', () => {
    writeLog([run('codex', CODEX, '2026-11-20T14:00:00+00:00', 'provider_limit', 'try again at 12:28 PM.')]);
    // 14:00 UTC is 11:00 in America/Sao_Paulo (UTC-3); 12:28 PM there is 15:28 UTC.
    const sp = route([], { TZ: 'America/Sao_Paulo' });
    assert.equal(sp.profiles.codex.cooling_until, '2026-11-20T15:28:00+00:00');
    // In UTC 12:28 PM is already past at 14:00, so it means tomorrow.
    const utc = route();
    assert.equal(utc.profiles.codex.cooling_until, '2026-11-21T12:28:00+00:00');
  });

  it('reads the Antigravity "Resets in" duration and keys the limit by quota group', () => {
    writeLog([run('agy', AGY_REVIEW, '2026-11-20T14:00:00+00:00', 'provider_limit',
      'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 107h24m20s.\n')]);
    const out = route();
    assert.equal(out.profiles['agy-review'].cooling_until, '2026-11-25T01:24:20+00:00');
    assert.equal(out.profiles.agy.cooling_until, '2026-11-25T01:24:20+00:00');
    assert.equal(out.profiles['agy-argon-review'].cooling_until, null);
    assert.deepEqual(out.review_routes.openai, ['agy-sonnet-review', 'agy-review']);
  });

  it('falls back to the default cooldown, which the environment can change', () => {
    writeLog([run('codex', CODEX, '2026-11-20T14:30:00+00:00', 'provider_limit', 'rate limit')]);
    const out = route();
    assert.equal(out.profiles.codex.cooling_until, '2026-11-20T15:30:00+00:00');
    assert.equal(out.profiles.codex.reset_source, 'default');
    assert.equal(route([], { DELEGATE_COOLDOWN_CODEX: '10m' }).profiles.codex.cooling_until, null);
    assert.equal(route([], { DELEGATE_COOLDOWN_CODEX: '2h' }).profiles.codex.cooling_until,
      '2026-11-20T16:30:00+00:00');
  });

  it('a limit whose stderr file is gone uses the default cooldown', () => {
    const rec = run('codex', CODEX, '2026-11-20T14:30:00+00:00', 'provider_limit', 'try again at 11:00 PM.');
    rmSync(rec.stderr);
    writeLog([rec]);
    assert.equal(route().profiles.codex.cooling_until, '2026-11-20T15:30:00+00:00');
  });

  it('a later run that reached the provider clears the limit; one that never ran does not', () => {
    const limit = run('codex', CODEX, '2026-11-20T14:00:00+00:00', 'provider_limit', 'try again at 11:00 PM.');
    writeLog([limit, run('codex', CODEX, '2026-11-20T14:20:00+00:00', 'slot_timeout')]);
    assert.equal(route().profiles.codex.cooling_until, '2026-11-20T23:00:00+00:00');
    writeLog([limit, run('codex', CODEX, '2026-11-20T14:20:00+00:00', 'none')]);
    assert.equal(route().profiles.codex.cooling_until, null);
    // Order in the file does not matter, only the completion time.
    writeLog([run('codex', CODEX, '2026-11-20T14:20:00+00:00', 'none'), limit]);
    assert.equal(route().profiles.codex.cooling_until, null);
  });

  it('a limit that already ended is not reported', () => {
    writeLog([run('codex', CODEX, '2026-11-20T10:00:00+00:00', 'provider_limit', 'try again at 2:59 PM.')]);
    assert.equal(route().profiles.codex.cooling_until, null);
  });

  it('warns when every reviewer of another family is cooling, with the time it returns', () => {
    writeLog([
      run('opencode', FLASH, '2026-11-20T14:00:00+00:00', 'provider_limit', 'try again at 5:51 PM.'),
      run('opencode', HY4, '2026-11-20T14:00:00+00:00', 'provider_limit', 'try again at 5:51 PM.'),
      run('opencode', SAVANT, '2026-11-20T14:00:00+00:00', 'provider_limit', 'try again at 5:51 PM.'),
      run('codex', CODEX, '2026-11-20T14:00:00+00:00', 'provider_limit', 'try again at 5:51 PM.'),
      run('agy', AGY_REVIEW, '2026-11-20T14:10:00+00:00', 'provider_limit', 'Resets in 100h0m0s.'),
      run('agy', 'claude-sonnet-5-5-medium', '2026-11-20T14:10:00+00:00', 'provider_limit', 'Resets in 100h0m0s.'),
      run('agy', 'gemini-4-argon-high', '2026-11-20T14:10:00+00:00', 'provider_limit', 'Resets in 100h0m0s.'),
    ]);
    const out = route();
    assert.ok(out.warnings.length >= 1);
    assert.match(out.warnings[0],
      /^hy4-flash: reviewers of another family cooling: flash-review until 2026-11-20T17:51:00\+00:00/);
    assert.match(out.warnings[0], /agy-sonnet-review until /);
    assert.doesNotMatch(out.warnings[0], /muse/);
    // The way out is the cheap reviewer, with the operator's yes; never Muse.
    assert.match(out.warnings[0], /the cheap reviewer claude-haiku-review can review with the operator's yes/);
    const text = runDelegate(['route', '--role', 'implement'], baseEnv);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^route: hy4-flash,flash,savant,codex,agy$/m);
    assert.match(text.stdout, /^review route after flash \(deepseek\): hy4-flash-review,savant-review,codex-review,agy-review,agy-sonnet-review$/m);
    assert.match(text.stdout, /^cooling: flash, flash-review, hy4-flash, hy4-flash-review, savant, savant-review, codex, codex-review until 2026-11-20T17:51:00\+00:00 \(provider\)$/m);
    assert.match(text.stdout,
      /^warning: hy4-flash: reviewers of another family cooling: flash-review until 2026-11-20T17:51:00\+00:00/m);
  });

  it('warns with the CLIs of another family that are not installed', () => {
    const text = runDelegate(['route', '--role', 'implement'], { ...baseEnv, PATH: '/usr/bin:/bin' });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout,
      /^warning: hy4-flash: reviewers of another family not installed: opencode, codex, agy; the cheap reviewer claude-haiku-review is not usable now either$/m);
  });

  it('a missing CLI moves its profiles to the end and is named', () => {
    const fakes = makeFakeBin(join(root, 'partial'), ['opencode', 'agy']);
    const out = route([], { PATH: `${fakes.binDir}:/usr/bin:/bin` });
    assert.equal(out.profiles.codex.found, false);
    assert.deepEqual(out.review_routes.deepseek,
      ['hy4-flash-review', 'savant-review', 'agy-review', 'agy-sonnet-review', 'codex-review']);
    assert.deepEqual(out.route, ['hy4-flash', 'flash', 'savant', 'agy', 'codex']);
  });

  it('ignores broken log lines and unknown models', () => {
    writeFileSync(join(atomicHome, 'delegate', 'runs.jsonl'),
      'not json\n' + JSON.stringify(run('codex', 'some-old-model', '2026-11-20T14:50:00+00:00', 'provider_limit', 'rate limit')) + '\n{"kind":"run"}\n');
    assert.equal(route().profiles.codex.cooling_until, null);
  });

  it('a V1 opencode is incompatible: route moves it last, names the version and the fix', () => {
    const v1 = { ...baseEnv, FAKE_OPENCODE_VERSION: '1.19.6' };
    const out = route([], v1);
    assert.equal(out.profiles.flash.found, true);
    assert.equal(out.profiles.flash.incompatible, '1.19.6');
    assert.equal(out.profiles['muse-review'].incompatible, '1.19.6');
    assert.equal(out.profiles.codex.incompatible, null);
    assert.deepEqual(out.route, ['codex', 'agy', 'hy4-flash', 'flash', 'savant']);
    assert.deepEqual(out.review_routes.deepseek,
      ['codex-review', 'agy-review', 'agy-sonnet-review', 'hy4-flash-review', 'savant-review']);
    const peak = route([], {
      ...v1, DELEGATE_PEAK_WINDOWS: '01:00-04:00,06:00-10:00', DELEGATE_NOW: '2026-11-27T08:00:00Z',
    });
    assert.deepEqual(peak.route, ['codex', 'agy', 'hy4-flash', 'flash', 'savant']);

    const text = runDelegate(['route', '--role', 'implement'], v1);
    assert.equal(text.status, 0, text.stderr);
    assert.equal(text.stdout.split('\n')[0], 'route: codex,agy,hy4-flash,flash,savant');
    assert.match(text.stdout, /^incompatible: .* \(opencode 1\.19\.6\) — opencode 1\.19\.6 is not supported: the runner needs the V2 CLI \(npm package @opencode\/cli, opencode 2\.x\); install it with "npm install -g @opencode\/cli" \(the opencode-ai package is the V1 CLI\)$/m);

    const profiles = runDelegate(['profiles'], { ...v1, DELEGATE_NO_FALLBACK_PATHS: '1' });
    assert.equal(profiles.status, 0, profiles.stderr);
    assert.match(profiles.stdout, /^flash \| opencode \| opencode-go\/deepseek-v4\.1-flash \| deepseek \| incompatible \(opencode 1\.19\.6; needs @opencode\/cli 2\.x\)$/m);
    assert.equal(profiles.stderr.split('is not supported').length - 1, 1, profiles.stderr);
  });

  it('accepts opencode v2.3.2 and marks an unreadable version as unknown', () => {
    const v2 = route([], { ...baseEnv, FAKE_OPENCODE_VERSION: 'opencode v2.3.2' });
    assert.equal(v2.profiles.flash.incompatible, null);
    assert.deepEqual(v2.route, ['hy4-flash', 'flash', 'savant', 'codex', 'agy']);

    for (const env of [{ FAKE_OPENCODE_VERSION: 'not a version' }, { FAKE_VERSION_EXIT: '1' }]) {
      const out = route([], { ...baseEnv, ...env });
      assert.equal(out.profiles.flash.incompatible, 'unknown', JSON.stringify(env));
      assert.deepEqual(out.route, ['codex', 'agy', 'hy4-flash', 'flash', 'savant']);
      assert.match(runDelegate(['route', '--role', 'implement'], { ...baseEnv, ...env }).stdout,
        /^incompatible: .* \(opencode unknown\) — opencode unknown is not supported/m);
    }
  });
});

describe('the delegate documentation follows the default routes', () => {
  const repo = join(fileURLToPath(new URL('.', import.meta.url)), '..');

  it('names Hy4 flash the default executor and Flash its reviewer in the catalog', () => {
    const catalog = parseYaml(readFileSync(join(repo, 'meta/catalog.yaml'), 'utf8'));
    const entry = catalog.core.delegate;
    assert.match(entry.description, /Hy4 flash/);
    assert.match(entry.description, /default executor/);
    assert.match(entry.description, /Flash the second executor/);
    assert.match(entry.description, /SubQ Savant 1\.4 Free/);
    assert.match(entry.description, /automatic reserve/);
    assert.doesNotMatch(entry.description, /DeepSeek V4\.1 Flash via OpenCode for every card/);
    const example = entry.examples.find(e => e.command.includes('T-12'));
    assert.match(example.description, /on Hy4 flash with a Flash review/);
  });

  it('does not call codex-review the first reviewer of Flash work', () => {
    const skill = delegateSkillText();
    const row = skill.split('\n').find(line => line.startsWith('| `codex-review`'));
    assert.ok(row, 'the codex-review row of the profile table is missing');
    assert.match(row, /first default reviewer of `agy` work/);
    assert.doesNotMatch(row, /first default reviewer of `flash`/);
  });
});
