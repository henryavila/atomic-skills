import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { createUi } from '../src/ui.js';

const CANCEL = Symbol('cancel');
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * A stand-in for @clack/prompts (the terminal is the external boundary):
 * records every call and answers prompts from `answers`, in order.
 */
function fakeTerminal(answers = []) {
  const queue = [...answers];
  const calls = [];
  const record = (kind) => (arg, extra) => {
    calls.push({ kind, arg: typeof arg === 'string' ? arg.replace(ANSI, '') : arg, extra });
  };
  const ask = (kind) => (options) => {
    calls.push({ kind, arg: options });
    return Promise.resolve(queue.shift());
  };
  const exits = [];
  const prompts = {
    intro: record('intro'),
    outro: record('outro'),
    note: record('note'),
    cancel: record('cancel'),
    log: { message: record('message'), success: record('success'), warn: record('warn') },
    select: ask('select'),
    multiselect: ask('multiselect'),
    confirm: ask('confirm'),
    text: ask('text'),
    isCancel: (value) => value === CANCEL,
  };
  const ui = createUi({ prompts, exit: (code) => exits.push(code) });
  const of = (kind) => calls.filter((call) => call.kind === kind);
  return { ui, calls, of, exits };
}

describe('ui display', () => {
  it('shows the old and new version on an update', () => {
    const terminal = fakeTerminal();

    terminal.ui.showIntro({ existingVersion: '1.0.0' }, { isUpdate: true, pkgVersion: '2.0.0' });

    assert.deepEqual(terminal.of('intro').map((c) => c.arg), ['atomic-skills v1.0.0 → v2.0.0  update']);
  });

  it('shows only the new version on a first install', () => {
    const terminal = fakeTerminal();

    terminal.ui.showIntro({}, { isUpdate: false, pkgVersion: '2.0.0' });

    assert.deepEqual(terminal.of('intro').map((c) => c.arg), ['atomic-skills v2.0.0']);
  });

  it('prints language, scope and IDEs, plus skills and conflicts when present', () => {
    const terminal = fakeTerminal();

    terminal.ui.printConfig({ lang: 'en', scope: 'user', ides: ['claude-code'], skillCount: 19 }, 2);

    assert.deepEqual(terminal.of('message').map((c) => c.arg), [
      '  Communication  en',
      '  Scope       user (~/)',
      '  IDEs        Claude Code',
      '  Skills      19',
      '  Conflicts   2 files modified locally',
    ]);
  });

  it('prints "none" without IDEs and the Portuguese label in pt', () => {
    const terminal = fakeTerminal();

    terminal.ui.printConfig({ lang: 'pt', scope: 'project', scopePath: '/repo', ides: [] });

    assert.deepEqual(terminal.of('message').map((c) => c.arg), [
      '  Comunicação  pt',
      '  Scope       project (/repo)',
      '  IDEs        none',
    ]);
  });

  it('summarises each IDE and shows next steps on a first install', () => {
    const terminal = fakeTerminal();
    const result = {
      files: [
        { path: '.claude/commands/atomic-skills/fix.md', source: 'core/fix.md' },
        { path: '.claude/commands/atomic-skills/hunt.md', source: 'core/hunt.md' },
        { path: '.claude/atomic-skills/_assets/x.md', source: '_assets/x.md' },
        { path: '.grok/plugins/atomic-skills/skills/fix/SKILL.md', source: 'core/fix.md' },
      ],
    };

    terminal.ui.showPostInstall(result, ['claude-code', 'grok'], 'en', true, 'project');

    const lines = terminal.of('success').map((c) => c.arg);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], 'Claude Code  2 skills → .claude/commands/atomic-skills/');
    // A plugin host already nests under its package root: no repeated namespace.
    assert.equal(lines[1], 'Grok Build  1 skills → .grok/plugins/atomic-skills/skills/');
    assert.equal(terminal.of('note').length, 1);
    assert.equal(terminal.of('note')[0].extra, 'Next steps');
    assert.deepEqual(terminal.of('outro').map((c) => c.arg), ['Done.']);
  });

  it('shows no next steps on an update', () => {
    const terminal = fakeTerminal();

    terminal.ui.showPostInstall({ files: [] }, ['claude-code'], 'en', false, 'project');

    assert.equal(terminal.of('note').length, 0);
    assert.deepEqual(terminal.of('outro').map((c) => c.arg), ['Done.']);
  });
});

describe('ui prompts', () => {
  it('offers install, language, IDEs and quit, and returns the choice', async () => {
    const terminal = fakeTerminal(['customize-ides']);

    const action = await terminal.ui.promptAction('en');

    assert.equal(action, 'customize-ides');
    const options = terminal.of('select')[0].arg.options;
    assert.deepEqual(options.map((o) => o.value), ['install', 'customize-lang', 'customize-ides', 'quit']);
    assert.equal(options[0].label, 'Install with detected defaults');
  });

  it('labels the first action as an update and adds view-conflicts when asked', async () => {
    const terminal = fakeTerminal(['install']);

    await terminal.ui.promptAction('en', { isUpdate: true, hasConflicts: true });

    const options = terminal.of('select')[0].arg.options;
    assert.equal(options[0].label, 'Update with current configuration');
    assert.deepEqual(options.map((o) => o.value), ['install', 'customize-lang', 'customize-ides', 'view-conflicts', 'quit']);
  });

  const cancellable = [
    ['promptAction', (ui) => ui.promptAction('en')],
    ['promptIDESelection', (ui) => ui.promptIDESelection('en')],
    ['promptLanguageSelection', (ui) => ui.promptLanguageSelection('en')],
    ['promptInstallScope', (ui) => ui.promptInstallScope('en')],
    ['promptConfirmUninstall', (ui) => ui.promptConfirmUninstall('en')],
    ['promptUninstallScope', (ui) => ui.promptUninstallScope('en')],
  ];
  for (const [name, call] of cancellable) {
    it(`${name} prints the cancel message and exits 0 when cancelled`, async () => {
      const terminal = fakeTerminal([CANCEL]);

      await call(terminal.ui);

      assert.deepEqual(terminal.of('cancel').map((c) => c.arg), ['Operation cancelled.']);
      assert.deepEqual(terminal.exits, [0]);
    });
  }

  it('marks current IDEs as detected and preselects only primary ones', async () => {
    const terminal = fakeTerminal([['cursor']]);

    const selected = await terminal.ui.promptIDESelection('en', ['claude-code', 'not-primary']);

    assert.deepEqual(selected, ['cursor']);
    const request = terminal.of('multiselect')[0].arg;
    assert.deepEqual(request.initialValues, ['claude-code']);
    assert.equal(request.options.find((o) => o.value === 'claude-code').hint, 'detected');
    assert.equal(request.options.find((o) => o.value === 'cursor').hint, undefined);
  });

  it('returns the chosen language', async () => {
    const terminal = fakeTerminal(['fr']);

    const language = await terminal.ui.promptLanguageSelection('en');

    assert.equal(language, 'fr');
    assert.equal(terminal.of('select')[0].arg.initialValue, 'en');
  });

  it('asks for a typed code on "Other" and returns it trimmed and lower-case', async () => {
    const terminal = fakeTerminal(['__other', '  JA ']);

    const language = await terminal.ui.promptLanguageSelection('en');

    assert.equal(language, 'ja');
  });

  it('refuses a typed code shorter than two characters, in the current language', async () => {
    const english = fakeTerminal(['__other', 'ja']);
    const portuguese = fakeTerminal(['__other', 'ja']);
    await english.ui.promptLanguageSelection('en');
    await portuguese.ui.promptLanguageSelection('pt');

    const englishError = english.of('text')[0].arg.validate('j');
    const portugueseError = portuguese.of('text')[0].arg.validate(' ');

    assert.equal(englishError, 'At least 2 characters');
    assert.equal(portugueseError, 'Mínimo 2 caracteres');
  });

  it('offers project scope with its path and keeps the initial scope', async () => {
    const terminal = fakeTerminal(['project']);

    const scope = await terminal.ui.promptInstallScope('en', {
      projectTarget: { ok: true, path: '/repo' }, initialScope: 'project',
    });

    assert.equal(scope, 'project');
    const request = terminal.of('select')[0].arg;
    assert.deepEqual(request.options.map((o) => [o.value, o.hint]), [['user', '~/'], ['project', '/repo']]);
    assert.equal(request.initialValue, 'project');
  });

  it('warns why project scope is unavailable and offers only user', async () => {
    const terminal = fakeTerminal(['user']);

    await terminal.ui.promptInstallScope('en', { projectTarget: { ok: false, reason: 'not a git repo' } });

    assert.deepEqual(terminal.of('warn').map((c) => c.arg), ['Project unavailable: not a git repo']);
    const request = terminal.of('select')[0].arg;
    assert.deepEqual(request.options.map((o) => o.value), ['user']);
    assert.equal(request.initialValue, 'user');
  });

  it('asks to confirm uninstall starting from "no" and returns the answer', async () => {
    const terminal = fakeTerminal([true]);

    const confirmed = await terminal.ui.promptConfirmUninstall('en');

    assert.equal(confirmed, true);
    assert.equal(terminal.of('confirm')[0].arg.initialValue, false);
  });

  it('returns the uninstall scope chosen', async () => {
    const terminal = fakeTerminal(['user']);

    const scope = await terminal.ui.promptUninstallScope('en');

    assert.equal(scope, 'user');
    assert.deepEqual(terminal.of('select')[0].arg.options.map((o) => o.value), ['project', 'user']);
  });
});
