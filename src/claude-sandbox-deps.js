/**
 * Claude Code's Bash sandbox, which the delegate skill's Claude reviewers
 * (`claude-review`, `claude-haiku-review`) require: they run with
 * `sandbox.failIfUnavailable`, so Claude Code refuses to start without it.
 *
 * What the sandbox needs (code.claude.com/docs/en/sandbox-setup):
 * - macOS: nothing to install; it uses the system's sandbox-exec.
 * - Linux and WSL2: bubblewrap (`bwrap`) and socat on PATH.
 *
 * The installer checks this after the skills are written. On Linux with a
 * terminal it offers to install what is missing with the system package
 * manager (sudo asks for the password in that terminal); otherwise it prints
 * the exact command. It never fails the install: the skills work without the
 * Claude reviewers, and the delegate runner refuses them until the programs
 * are there.
 *
 * Packages installed here are system packages shared with other programs, so
 * the uninstaller leaves them in place (CLAUDE.md, install/uninstall parity).
 */
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import pc from 'picocolors';

/** @type {Array<[string, string]>} */
const LINUX_TOOLS = [['bwrap', 'bubblewrap'], ['socat', 'socat']];

/** @type {Array<[string, string[]]>} */
const PACKAGE_MANAGERS = [
  ['apt-get', ['install', '-y']],
  ['dnf', ['install', '-y']],
  ['pacman', ['-S', '--needed', '--noconfirm']],
  ['zypper', ['install', '-y']],
  ['apk', ['add']],
];

/** The path of an executable `name` on `pathValue`, or null. */
export function findOnPath(name, pathValue) {
  for (const dir of String(pathValue || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

function claudeInstalled(env) {
  // The runner also looks in the usual user bin folders, so this does too.
  const home = env.HOME || '';
  const dirs = [env.PATH];
  if (home) dirs.push(join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'));
  return Boolean(findOnPath('claude', dirs.filter(Boolean).join(delimiter)));
}

/** The install command for `packages`, or null when no known package manager is on PATH. */
function installArgv(packages, env, isRoot) {
  const manager = PACKAGE_MANAGERS.find(([name]) => findOnPath(name, env.PATH));
  if (!manager) return null;
  const [name, args] = manager;
  return [...(isRoot ? [] : ['sudo']), name, ...args, ...packages];
}

/**
 * What the Claude reviewers' sandbox needs on this machine.
 * @returns {{ status: 'ok'|'missing'|'unchecked'|'no-claude', missing: string[],
 *   packages: string[], argv: string[]|null, command: string|null }}
 */
export function claudeSandboxDeps({
  platform = process.platform,
  env = process.env,
  isRoot = typeof process.getuid === 'function' && process.getuid() === 0,
} = {}) {
  const none = { missing: [], packages: [], argv: null, command: null };
  if (platform === 'darwin') return { status: 'ok', ...none };
  if (platform !== 'linux') return { status: 'unchecked', ...none };
  // Without Claude Code there is no Claude reviewer to start.
  if (!claudeInstalled(env)) return { status: 'no-claude', ...none };
  const absent = LINUX_TOOLS.filter(([tool]) => !findOnPath(tool, env.PATH));
  if (absent.length === 0) return { status: 'ok', ...none };
  const packages = absent.map(([, pkg]) => pkg);
  const argv = installArgv(packages, env, isRoot);
  return {
    status: 'missing',
    missing: absent.map(([tool]) => tool),
    packages,
    argv,
    command: argv && argv.join(' '),
  };
}

function missingMessage(state, lang) {
  const names = state.missing.join(', ');
  if (lang === 'pt') {
    return `O sandbox do Claude Code precisa de ${names}, que não está instalado: os revisores `
      + 'claude-review e claude-haiku-review da skill delegate não iniciam sem ele.';
  }
  return `Claude Code's sandbox needs ${names}, not installed: the delegate skill's `
    + 'claude-review and claude-haiku-review reviewers cannot start without it.';
}

function commandMessage(state, lang) {
  if (state.command) {
    return lang === 'pt' ? `Para instalar: ${state.command}` : `To install: ${state.command}`;
  }
  const pkgs = state.packages.join(' ');
  return lang === 'pt'
    ? `Instale ${pkgs} com o gerenciador de pacotes do sistema.`
    : `Install ${pkgs} with the system package manager.`;
}

async function operatorSaysYes(confirm, state) {
  if (!confirm) return true;
  try {
    return (await confirm(state)) === true;
  } catch {
    return false;
  }
}

function runQuietly(run, argv) {
  try {
    return run(argv);
  } catch {
    return 1;
  }
}

function defaultRun(argv) {
  const status = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit' }).status;
  return status === null ? 1 : status;
}

/** Installs what is missing; true when the sandbox is ready afterwards. */
async function tryInstall(state, { confirm, run, detect }) {
  if (!(await operatorSaysYes(confirm, state))) return false;
  if (runQuietly(run, state.argv) !== 0) return false;
  return claudeSandboxDeps(detect).status === 'ok';
}

function safeState(detect) {
  try {
    return claudeSandboxDeps(detect);
  } catch {
    return null;
  }
}

/**
 * Check the sandbox programs and install them when it can; never throws.
 *
 * @param {object} [options]
 * @param {string} [options.lang]
 * @param {boolean} [options.tty] a terminal is attached (sudo can ask there)
 * @param {(state: object) => Promise<boolean>|boolean} [options.confirm] asks the operator; absent = yes
 * @param {(argv: string[]) => number} [options.run] runs the install command, returns its exit code
 * @param {(line: string) => void} [options.log]
 * @param {string} [options.platform]
 * @param {Record<string, string|undefined>} [options.env]
 * @param {boolean} [options.isRoot]
 * @returns {Promise<{ status: string, command: string|null, installed: boolean }>}
 */
export async function ensureClaudeSandboxDeps({
  lang = 'en',
  tty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  confirm = undefined,
  run = defaultRun,
  log = (line) => console.log(line),
  ...detect
} = {}) {
  const state = safeState(detect);
  if (!state) return { status: 'unchecked', command: null, installed: false };
  if (state.status !== 'missing') return { status: state.status, command: null, installed: false };
  log(`  ${pc.yellow('!')} ${missingMessage(state, lang)}`);
  if (state.argv && tty && await tryInstall(state, { confirm, run, detect })) {
    log(`  ${pc.green('✓')} ${lang === 'pt' ? 'Sandbox do Claude Code pronto.' : "Claude Code's sandbox is ready."}`);
    return { status: 'installed', command: state.command, installed: true };
  }
  log(`    ${commandMessage(state, lang)}`);
  return { status: 'missing', command: state.command, installed: false };
}
