/**
 * Workstream hooks runtime layer — opt-in registration of the three hook
 * commands that feed a workstream, as a pure planner over the journal:
 *
 *   jsonMerge into <basePath>/.claude/settings.json (the same Claude settings
 *   file the auto-update layer owns) with one entry for SessionStart,
 *   UserPromptSubmit and Stop, each running the installed delegate.py with
 *   `workstream hook`.
 *
 * Claude Code only: a Stop hook runs in every session of the install, so the
 * option is off by default and `--no-workstream-hooks` removes it. Ownership is
 * the command itself (an Atomic Skills assets delegate.py with `workstream
 * hook`), so reconcile removes stale owned forms before install and never
 * touches a foreign hook. Uninstall is the journal's jsonMerge revert — this
 * module adds nothing outside the journal.
 */

import { readManifest } from '../manifest.js';
import { getAssetsDir } from '../config.js';
import { join } from 'node:path';
import { CLAUDE_SETTINGS_REL, reconcileHookSurfaces } from './auto-update.js';

/** Events the workstream picker serves. */
export const WORKSTREAM_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop'];

/** Stable journal identity of the single Claude settings merge. */
export const WORKSTREAM_HOOK_EFFECT_ID = 'workstream-hooks:claude-code';

/** IDE whose settings file holds the hooks. */
const CLAUDE_IDE = 'claude-code';

/** Timeout, in seconds, for each hook command. */
const HOOK_TIMEOUT = 20;

/** Ownership proof: an Atomic Skills assets delegate.py serving the hook. */
const DELEGATE_HOOK_RE =
  /(?:^|[/\\])\.claude[/\\]atomic-skills[/\\]_assets[/\\]delegate\.py["']?\s+workstream\s+hook$/;

/**
 * True when a hook command runs the installed workstream hook, quoted or not.
 * @param {unknown} command
 * @returns {boolean}
 */
export function isWorkstreamHookCommand(command) {
  if (typeof command !== 'string') return false;
  return DELEGATE_HOOK_RE.test(command.trim());
}

/**
 * Path of the installed delegate.py this scope serves, resolved the way the
 * rendered skill text resolves {{ASSETS_PATH}}.
 * @param {string} basePath install root
 * @returns {string}
 */
export function workstreamDelegatePath(basePath) {
  return join(basePath, getAssetsDir(CLAUDE_IDE), 'delegate.py');
}

/**
 * Desired command: the installed delegate.py with `workstream hook`.
 * @param {string} basePath
 * @returns {string}
 */
export function workstreamHookCommand(basePath) {
  return `python3 "${workstreamDelegatePath(basePath)}" workstream hook`;
}

/**
 * A prior journal record proves the hooks are ours, so an unattended update
 * keeps the operator's choice when no flag is passed.
 * @param {string} basePath
 * @returns {boolean}
 */
export function hasOwnedWorkstreamHooks(basePath) {
  return (readManifest(basePath)?.effects ?? []).some(
    (effect) => effect.type === 'jsonMerge' && effect.id === WORKSTREAM_HOOK_EFFECT_ID,
  );
}

/**
 * @param {string[]|undefined} ides
 * @returns {boolean}
 */
function selectsClaude(ides) {
  return !Array.isArray(ides) || ides.includes(CLAUDE_IDE);
}

/**
 * The command to register, or null to leave the surface with no entry of ours.
 * `workstreamHooks === undefined` keeps a prior opt-in (like global
 * instructions); an owned entry also survives an IDE selection change.
 *
 * @param {string} basePath
 * @param {{ ides?: string[], workstreamHooks?: boolean }} config
 * @returns {string|null}
 */
export function resolveWorkstreamHookCommand(basePath, config = {}) {
  const owned = hasOwnedWorkstreamHooks(basePath);
  const enabled = typeof config.workstreamHooks === 'boolean' ? config.workstreamHooks : owned;
  if (!enabled) return null;
  if (!owned && !selectsClaude(config.ides)) return null;
  return workstreamHookCommand(basePath);
}

/**
 * @param {string} command
 * @returns {{ hooks: Array<{ type: string, command: string, timeout: number }> }}
 */
function hookEntry(command) {
  return { hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT }] };
}

/**
 * Delta registering the same command on the three workstream events.
 * @param {string} command
 * @returns {Record<string, object[]>}
 */
export function workstreamHooksDelta(command) {
  return Object.fromEntries(WORKSTREAM_HOOK_EVENTS.map((event) => [event, [hookEntry(command)]]));
}

/**
 * Remove every workstream hook that is not the exact desired form, for the
 * next plan. Third-party hooks and the auto-update SessionStart entry stay.
 *
 * @param {string} basePath
 * @param {{ ides?: string[], workstreamHooks?: boolean }} config
 * @returns {number} removed hook entries
 */
export function reconcileWorkstreamHooksSurface(basePath, config = {}) {
  // An install that never passed the option leaves the surface alone, even if
  // the operator pasted the example hooks by hand.
  if (typeof config.workstreamHooks !== 'boolean' && !hasOwnedWorkstreamHooks(basePath)) return 0;
  const command = resolveWorkstreamHookCommand(basePath, config);
  const desiredHook = command == null
    ? null
    : { type: 'command', command, timeout: HOOK_TIMEOUT };
  return reconcileHookSurfaces(basePath, WORKSTREAM_HOOK_EVENTS.map((event) => ({
    rel: CLAUDE_SETTINGS_REL,
    event,
    desiredHook,
    isOwnedHook: (hook) => isWorkstreamHookCommand(hook.command),
  })));
}

export function createWorkstreamHooksProvider() {
  return {
    plan(config, { basePath }) {
      const command = resolveWorkstreamHookCommand(basePath, config);
      if (!command) return [];
      return [{
        type: 'jsonMerge',
        id: WORKSTREAM_HOOK_EFFECT_ID,
        args: {
          basePath,
          path: CLAUDE_SETTINGS_REL,
          delta: { hooks: workstreamHooksDelta(command) },
        },
      }];
    },
  };
}
