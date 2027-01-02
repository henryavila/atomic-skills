import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The `status-gate` block belonged to the removed `project` skill. It orders the
 * agent to read files nothing writes any more, so a project that still has it
 * gets a notice; the block is cut only after the operator's yes.
 */
const FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md'];
const START = /^<!-- atomic-skills:status-gate:start\b[^>]*-->[ \t]*\r?$/gm;
const END = /^<!-- atomic-skills:status-gate:end\b[^>]*-->[ \t]*(?:\r?\n|$)/gm;

const TEXT = {
  pt: {
    found: (path) => `${path} ainda tem o bloco "status-gate" de uma skill removida; ele manda o agente ler arquivos que não existem mais.`,
    how: 'Para remover só esse bloco: npx @henryavila/atomic-skills install --remove-status-gate',
    unpaired: (path) => `${path}: os marcadores do bloco não formam um par; remova à mão.`,
    ask: 'Remover esse bloco agora?',
    removed: (path) => `${path}: bloco "status-gate" removido.`,
  },
  en: {
    found: (path) => `${path} still has the "status-gate" block of a removed skill; it tells the agent to read files that no longer exist.`,
    how: 'To remove only that block: npx @henryavila/atomic-skills install --remove-status-gate',
    unpaired: (path) => `${path}: the markers of the block do not pair; remove it by hand.`,
    ask: 'Remove that block now?',
    removed: (path) => `${path}: "status-gate" block removed.`,
  },
};

/**
 * @param {string} root
 * @returns {Array<{ path: string, text: string, paired: boolean, from: number, to: number }>}
 */
export function findStatusGates(root) {
  return FILES.flatMap((path) => {
    const file = join(root, path);
    if (!existsSync(file)) return [];
    const text = readFileSync(file, 'utf8');
    const starts = [...text.matchAll(START)];
    const ends = [...text.matchAll(END)];
    if (starts.length + ends.length === 0) return [];
    const paired = starts.length === 1 && ends.length === 1 && starts[0].index < ends[0].index;
    const from = paired ? starts[0].index : -1;
    const to = paired ? ends[0].index + ends[0][0].length : -1;
    return [{ path, text, paired, from, to }];
  });
}

/** Cut the block, and one of the two blank lines it stood between. */
function cut({ text, from, to }) {
  const before = text.slice(0, from);
  const after = text.slice(to);
  return before + (/(^|\n)\r?\n$/.test(before) ? after.replace(/^\r?\n/, '') : after);
}

/**
 * Tell the operator about each leftover block and remove it only with a yes:
 * the `--remove-status-gate` flag, or the answer to `prompt` (a cancelled one is a no).
 *
 * @param {object} options
 * @param {string} options.root
 * @param {string} options.lang
 * @param {boolean} [options.remove]
 * @param {(question: { message: string, initialValue: boolean }) => Promise<boolean | symbol>} [options.prompt]
 * @param {(line: string) => void} [options.log]
 */
export async function reviewStatusGates({ root, lang, remove = false, prompt, log = console.log }) {
  const gates = findStatusGates(root);
  if (gates.length === 0) return;
  const text = lang === 'pt' ? TEXT.pt : TEXT.en;
  for (const gate of gates) log(`  ${gate.paired ? text.found(gate.path) : text.unpaired(gate.path)}`);
  const removable = gates.filter((gate) => gate.paired);
  if (removable.length === 0) return;
  const agreed = remove || (prompt && await prompt({ message: text.ask, initialValue: false })) === true;
  if (!agreed) {
    log(`  ${text.how}`);
    return;
  }
  for (const gate of removable) {
    writeFileSync(join(root, gate.path), cut(gate));
    log(`  ${text.removed(gate.path)}`);
  }
}
