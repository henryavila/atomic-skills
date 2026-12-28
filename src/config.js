import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILL_NAMESPACE = 'atomic-skills';

/**
 * Explicit tool-name adapters per PUBLIC_IDE_ID (F2/T-001).
 * No host free-rides Claude names. agy aliases to the antigravity profile.
 * Unknown hosts fall back to HOST_TOOL_PROFILE_UNKNOWN (non-Claude).
 */
export const HOST_TOOL_PROFILES = {
  'claude-code': {
    BASH_TOOL: 'Bash',
    READ_TOOL: 'Read tool',
    WRITE_TOOL: 'Write tool',
    REPLACE_TOOL: 'Edit tool',
    GREP_TOOL: 'Grep',
    GLOB_TOOL: 'Glob',
    INVESTIGATOR_TOOL: 'Agent',
    ARG_VAR: '$ARGUMENTS',
    ASK_USER_QUESTION_TOOL: 'AskUserQuestion tool',
  },
  cursor: {
    BASH_TOOL: 'Shell',
    READ_TOOL: 'Read',
    WRITE_TOOL: 'Write',
    REPLACE_TOOL: 'StrReplace',
    GREP_TOOL: 'Grep',
    GLOB_TOOL: 'Glob',
    INVESTIGATOR_TOOL: 'Task',
    ARG_VAR: '$ARGUMENTS',
    ASK_USER_QUESTION_TOOL:
      'ask the user via a multiple-choice prompt (no native tool — render the question + options in plain text)',
  },
  antigravity: {
    BASH_TOOL: 'run_command',
    READ_TOOL: 'view_file',
    WRITE_TOOL: 'write_to_file',
    REPLACE_TOOL: 'replace_file_content',
    GREP_TOOL: 'grep',
    GLOB_TOOL: 'find',
    INVESTIGATOR_TOOL: 'invoke_subagent',
    ARG_VAR: '$ARGUMENTS',
    ASK_USER_QUESTION_TOOL: 'ask_question',
  },
  codex: {
    BASH_TOOL: 'shell',
    READ_TOOL: 'read_file',
    WRITE_TOOL: 'apply_patch',
    REPLACE_TOOL: 'apply_patch',
    GREP_TOOL: 'grep_files',
    GLOB_TOOL: 'list_dir',
    INVESTIGATOR_TOOL: 'spawn_agent',
    ARG_VAR: '$ARGUMENTS',
    ASK_USER_QUESTION_TOOL:
      'ask the user via a multiple-choice prompt (no native tool — render the question + options in plain text)',
  },
  opencode: {
    BASH_TOOL: 'bash',
    READ_TOOL: 'read',
    WRITE_TOOL: 'write',
    REPLACE_TOOL: 'edit',
    GREP_TOOL: 'grep',
    GLOB_TOOL: 'glob',
    INVESTIGATOR_TOOL: 'task',
    ARG_VAR: '$ARGUMENTS',
    ASK_USER_QUESTION_TOOL:
      'ask the user via a multiple-choice prompt (no native tool — render the question + options in plain text)',
  },
  'github-copilot': {
    BASH_TOOL: 'run_in_terminal',
    READ_TOOL: 'read_file',
    WRITE_TOOL: 'create_file',
    REPLACE_TOOL: 'replace_string_in_file',
    GREP_TOOL: 'grep_search',
    GLOB_TOOL: 'file_search',
    INVESTIGATOR_TOOL: 'agent',
    ARG_VAR: '$ARGUMENTS',
    ASK_USER_QUESTION_TOOL:
      'ask the user via a multiple-choice prompt (no native tool — render the question + options in plain text)',
  },
  grok: {
    BASH_TOOL: 'run_terminal_command',
    READ_TOOL: 'read_file',
    WRITE_TOOL: 'write',
    REPLACE_TOOL: 'search_replace',
    GREP_TOOL: 'grep',
    GLOB_TOOL: 'list_dir',
    INVESTIGATOR_TOOL: 'spawn_subagent',
    ARG_VAR: '$ARGUMENTS',
    ASK_USER_QUESTION_TOOL: 'ask_user_question',
  },
};

/** Non-Claude fallback when ideId is unknown — never freerides Claude tokens. */
export const HOST_TOOL_PROFILE_UNKNOWN = {
  BASH_TOOL: 'shell',
  READ_TOOL: 'read_file',
  WRITE_TOOL: 'write_file',
  REPLACE_TOOL: 'edit_file',
  GREP_TOOL: 'search',
  GLOB_TOOL: 'find_files',
  INVESTIGATOR_TOOL: 'delegate',
  ARG_VAR: '$ARGUMENTS',
  ASK_USER_QUESTION_TOOL:
    'ask the user via a multiple-choice prompt (no native tool — render the question + options in plain text)',
};

/**
 * Resolve the tool-name map for an IDE id (e.g. agy → antigravity).
 * @param {string} ideId
 * @returns {Record<string, string>}
 */
export function getHostToolProfile(ideId) {
  if (ideId === 'agy' || ideId === 'antigravity') return { ...HOST_TOOL_PROFILES.antigravity };
  if (HOST_TOOL_PROFILES[ideId]) return { ...HOST_TOOL_PROFILES[ideId] };
  return { ...HOST_TOOL_PROFILE_UNKNOWN };
}

/**
 * Hosts that own a SessionStart auto-update surface (capability matrix F2/T-002).
 * Derived from meta/host-qualification.json when present; safe defaults otherwise.
 */
export const AUTO_UPDATE_HOST_CAPABILITIES = {
  'claude-code': { capability: 'session-start-hook', surface: '.claude/settings.json' },
  grok: {
    capability: 'session-start-hook',
    surface: '.grok/hooks/atomic-skills-auto-update.json',
  },
};

/**
 * Read support tiers from meta/host-qualification.json (lazy, cached).
 * @returns {Record<string, 'operational'|'layout-only'>}
 */
let _supportTierCache = null;
export function getHostSupportTier() {
  if (_supportTierCache) return { ..._supportTierCache };
  const here = dirname(fileURLToPath(import.meta.url));
  const manifestPath = join(here, '..', 'meta', 'host-qualification.json');
  const tiers = {};
  if (existsSync(manifestPath)) {
    try {
      const doc = JSON.parse(readFileSync(manifestPath, 'utf8'));
      for (const host of doc.hosts || []) {
        if (host?.id && host.supportTier) tiers[host.id] = host.supportTier;
      }
    } catch {
      /* fall through to empty — callers treat missing as unknown */
    }
  }
  _supportTierCache = tiers;
  return { ...tiers };
}

/** @internal test helper */
export function _resetHostSupportTierCache() {
  _supportTierCache = null;
}

export const IDE_CONFIG = {
  'claude-code': {
    name: 'Claude Code',
    dir: '.claude/commands',
    format: 'command',
    filePattern: (skillName) => posix.join(SKILL_NAMESPACE, `${skillName}.md`),
    supportsUserScope: true,
  },
  'cursor': {
    name: 'Cursor',
    dir: '.cursor/skills',
    format: 'markdown',
    filePattern: (skillName) => posix.join(SKILL_NAMESPACE, skillName, 'SKILL.md'),
    supportsUserScope: true,
  },
  'antigravity': {
    name: 'Antigravity',
    dir: '.agent/skills',
    format: 'markdown',
    // Antigravity discovers only `SKILL.md` and `*/SKILL.md` under .agent/skills
    // (one-level depth). Nested `atomic-skills/<skill>/SKILL.md` is invisible
    // to the scanner — install each skill as `atomic-skills-<skill>/SKILL.md`.
    filePattern: (skillName) => posix.join(`${SKILL_NAMESPACE}-${skillName}`, 'SKILL.md'),
    supportsUserScope: true,
    namespaceRoot: false,
  },
  'codex': {
    name: 'Codex',
    dir: '.agents/skills',
    format: 'markdown',
    filePattern: (skillName) => posix.join(SKILL_NAMESPACE, skillName, 'SKILL.md'),
    supportsUserScope: true,
  },
  'opencode': {
    name: 'OpenCode',
    dir: '.opencode/skills',
    // User scope installs under $HOME, where OpenCode's global source is
    // ~/.config/opencode/skills (not ~/.opencode/skills, which only resolves
    // when the session runs from the home directory).
    userDir: '.config/opencode/skills',
    format: 'markdown',
    // OpenCode scans a skills source recursively, but a directory containing
    // SKILL.md is ONE skill and is never searched inside. A namespace-root
    // `atomic-skills/SKILL.md` therefore hides every nested skill; keep the
    // nested layout but install no root file.
    filePattern: (skillName) => posix.join(SKILL_NAMESPACE, skillName, 'SKILL.md'),
    supportsUserScope: true,
    namespaceRootFile: false,
  },
  'github-copilot': {
    name: 'GitHub Copilot',
    dir: '.github/skills',
    format: 'markdown',
    filePattern: (skillName) => posix.join(SKILL_NAMESPACE, skillName, 'SKILL.md'),
    supportsUserScope: true,
  },
  'grok': {
    name: 'Grok Build',
    // Plugin package root owns skills/; no nested SKILL_NAMESPACE segment.
    dir: '.grok/plugins/atomic-skills/skills',
    format: 'markdown',
    filePattern: (skillName) => posix.join(skillName, 'SKILL.md'),
    supportsUserScope: true,
    delivery: 'plugin',
  },
};

export const PUBLIC_IDE_IDS = Object.keys(IDE_CONFIG);

/**
 * Hosts that have been exercised end-to-end in real agent sessions
 * (install → discovery → invoke → skill body with host tool names).
 * Everyone else in IDE_CONFIG is **theoretical** support: layout paths +
 * tool-name adapters exist and install, but they are not battle-tested.
 *
 * Distinct from host-qualification `operational` vs `layout-only` (CLI probe
 * receipts). This list is the product-facing “we actually use these” set.
 */
export const TESTED_IDE_IDS = Object.freeze([
  'claude-code',
  'cursor',
  'codex',
  'grok',
  'antigravity',
]);

/**
 * Product-facing support label for README / docs.
 * @param {string} ideId
 * @returns {'Tested' | 'Theoretical'}
 */
export function getIdeSupportLabel(ideId) {
  if (TESTED_IDE_IDS.includes(ideId)) return 'Tested';
  return 'Theoretical';
}

/**
 * Paths where the atomic-skills namespace USED to live in older versions
 * before IDE_CONFIG was refactored. Each entry is relative to basePath
 * (`~/` for user scope, `./` for project scope); the SKILL_NAMESPACE suffix
 * is appended at scan time. The orphan detector visits these on every
 * install and removes any leftover namespace dir + descendants.
 *
 * Why: the manifest-based orphan removal in installSkills() only tracks
 * files at CURRENT IDE_CONFIG paths. When an IDE's path is migrated
 * (e.g. .claude/skills/ → .claude/commands/), files installed before
 * the migration become invisible to the manifest and never get cleaned.
 *
 * Add an entry whenever IDE_CONFIG[id].dir changes for an existing IDE.
 */
export const LEGACY_NAMESPACE_PATHS = [
  {
    dir: '.claude/skills',
    reason: 'pre-1.x Claude Code skills directory (migrated to .claude/commands/)',
  },
  {
    dir: '.gemini/skills',
    reason:
      'legacy Gemini CLI skills directory (migrated to Antigravity .agent/skills/)',
    prefixed: true,
  },
  {
    dir: '.gemini/commands',
    reason:
      'legacy Gemini CLI commands directory (migrated to Antigravity .agent/skills/)',
    prefixed: true,
  },
];

export function normalizeIdeId(ideId) {
  if (ideId === 'agy' || ideId === 'gemini') return 'antigravity';
  return ideId;
}

/**
 * Deduplicate IDE ids while preserving order.
 * Normalizes aliases ('agy' -> 'antigravity', 'gemini' -> 'antigravity')
 * and drops unrecognized IDE ids.
 */
export function normalizeIDESelection(ides) {
  const unique = [];
  for (const rawId of ides) {
    const id = normalizeIdeId(rawId);
    if (!unique.includes(id) && IDE_CONFIG[id]) unique.push(id);
  }
  return unique;
}

/**
 * Install directory for an IDE, relative to the install base.
 * User scope may differ from project scope (e.g. OpenCode reads
 * ~/.config/opencode/skills globally but <repo>/.opencode/skills in a project).
 * @param {string} ideId
 * @param {''|'user'|'project'} [scope]
 * @returns {string}
 */
export function getIdeDir(ideId, scope) {
  const ide = IDE_CONFIG[normalizeIdeId(ideId)];
  return scope === 'user' && ide.userDir ? ide.userDir : ide.dir;
}

export function getSkillPath(ideId, skillName, scope) {
  const ide = IDE_CONFIG[normalizeIdeId(ideId)];
  return posix.join(getIdeDir(ideId, scope), ide.filePattern(skillName));
}

/**
 * Project-root-relative directory where the shared `_assets/` (lazy-detail
 * instruction files + templates) install for a given IDE.
 *
 * It is a deliberate SIBLING of the command/skill tree — one level ABOVE
 * `ide.dir` (e.g. `.claude/atomic-skills/_assets`, not
 * `.claude/commands/atomic-skills/_assets`). Reason: every IDE recursively scans
 * its command/skill dir (`.claude/commands/`, `.cursor/skills/`, …) and registers
 * EVERY `.md` it finds — so assets parked inside that tree leak into the slash
 * palette as bogus `_assets:*` commands. Hoisting them out of the scanned tree
 * keeps them inert (readable only by explicit path via {{ASSETS_PATH}}).
 *
 * Skills reference this via the {{ASSETS_PATH}} template variable; render.js
 * prefixes `~/` for user scope so it resolves cross-repo.
 */
export function getAssetsDir(ideId, scope) {
  const ide = IDE_CONFIG[normalizeIdeId(ideId)];
  const ideDir = getIdeDir(ideId, scope);
  // Plugin delivery: assets are a sibling of skills/ inside the plugin package
  // (e.g. .grok/plugins/atomic-skills/_assets). Do not apply the generic
  // "parent of ide.dir + atomic-skills/_assets" formula — that would nest
  // assets outside the plugin package.
  if (ide.delivery === 'plugin') {
    return `${posix.dirname(ideDir)}/_assets`;
  }
  const parent = posix.dirname(ideDir);
  return ide.format === 'toml'
    ? `${parent}/${SKILL_NAMESPACE}-_assets`   // toml IDEs use the flat name pattern
    : `${parent}/${SKILL_NAMESPACE}/_assets`;  // markdown/command IDEs use the directory pattern
}

export function getSkillFormat(ideId) {
  return IDE_CONFIG[normalizeIdeId(ideId)].format;
}

export function getNamespaceRootPath(ideId, scope) {
  const ide = IDE_CONFIG[normalizeIdeId(ideId)];
  if (!ide || ide.format !== 'markdown') return null;
  // Plugin package IS the namespace (plugin.json); no nested atomic-skills/SKILL.md.
  if (ide.delivery === 'plugin') return null;
  if (ide.namespaceRoot === false) return null;
  // Nested layout that must not carry a root file (OpenCode: a root SKILL.md
  // makes the scanner treat the namespace dir as one skill and skip children).
  if (ide.namespaceRootFile === false) return null;
  return posix.join(getIdeDir(ideId, scope), SKILL_NAMESPACE, 'SKILL.md');
}
