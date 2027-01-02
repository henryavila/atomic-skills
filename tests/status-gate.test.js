import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findStatusGates, reviewStatusGates } from '../src/status-gate.js';

const BLOCK = '<!-- atomic-skills:status-gate:start v=2.0.0 -->\n## Status Tracking\nBEFORE any edit…\n<!-- atomic-skills:status-gate:end -->\n';

describe('leftover status-gate block', () => {
  let dir; let lines;
  const file = () => join(dir, 'CLAUDE.md');
  const review = (options = {}) => reviewStatusGates({ root: dir, lang: 'en', log: (line) => lines.push(line), ...options });
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'as-gate-')); lines = []; });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('says nothing in a project without the block', async () => {
    writeFileSync(file(), '# Project\n');
    await review({ remove: true });
    assert.deepEqual(lines, []);
  });

  it('only warns, with the command, when nobody answered', async () => {
    writeFileSync(file(), `# Project\n\n${BLOCK}\nRule.\n`);
    await review();
    assert.equal(readFileSync(file(), 'utf8'), `# Project\n\n${BLOCK}\nRule.\n`);
    assert.match(lines.join('\n'), /CLAUDE\.md/);
    assert.match(lines.join('\n'), /--remove-status-gate/);
  });

  it('removes only the block after a yes, and keeps it after a no', async () => {
    writeFileSync(file(), `# Project\r\n\r\n${BLOCK}\r\nRule.\r\n`);
    for (const answer of [false, Symbol('cancel')]) {
      await review({ prompt: async () => answer });
      assert.match(readFileSync(file(), 'utf8'), /status-gate/);
    }
    const asked = [];
    await review({ prompt: async (question) => { asked.push(question); return true; } });
    assert.deepEqual(asked, [{ message: 'Remove that block now?', initialValue: false }]);
    assert.equal(readFileSync(file(), 'utf8'), '# Project\r\n\r\nRule.\r\n');
  });

  it('the flag is a yes, and covers the other instruction files', async () => {
    mkdirSync(join(dir, '.github'));
    for (const name of ['AGENTS.md', '.github/copilot-instructions.md']) writeFileSync(join(dir, name), `A\n${BLOCK}B\n`);
    await review({ remove: true });
    for (const name of ['AGENTS.md', '.github/copilot-instructions.md']) assert.equal(readFileSync(join(dir, name), 'utf8'), 'A\nB\n');
  });

  it('never cuts a file whose markers do not pair', async () => {
    const text = `A\n<!-- atomic-skills:status-gate:start v=2.0.0 -->\nB\n`;
    writeFileSync(file(), text);
    await review({ remove: true });
    assert.equal(readFileSync(file(), 'utf8'), text);
    assert.match(lines.join('\n'), /by hand/);
    assert.equal(findStatusGates(dir)[0].paired, false);
  });
});
