import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { parseFrontmatter } from '../scripts/lib/frontmatter.js';

describe('parseFrontmatter', () => {
  it('refuses content that is not a string', () => {
    const result = parseFrontmatter(undefined);

    assert.deepEqual(result, { error: 'content is not a string' });
  });

  it('refuses a file that does not open with a fence', () => {
    const result = parseFrontmatter('title: x\n---\nbody\n');

    assert.deepEqual(result, { error: 'file does not start with `---` fence' });
  });

  it('refuses a file without a closing fence', () => {
    const result = parseFrontmatter('---\ntitle: x\nbody\n');

    assert.deepEqual(result, { error: 'no closing `---` fence found' });
  });

  it('reports invalid YAML between the fences', () => {
    const result = parseFrontmatter('---\ntitle: [x\n---\nbody\n');

    assert.match(result.error, /^YAML parse error: /);
    assert.equal(result.frontmatter, undefined);
  });

  it('refuses frontmatter that is a list', () => {
    const result = parseFrontmatter('---\n- a\n- b\n---\nbody\n');

    assert.deepEqual(result, { error: 'frontmatter is not a YAML object' });
  });

  it('splits a CRLF file into frontmatter and body', () => {
    const result = parseFrontmatter('---\r\nstatus: draft\r\n---\r\n# Plan\r\ntext\r\n');

    assert.deepEqual(result, { frontmatter: { status: 'draft' }, body: '# Plan\ntext\n' });
  });
});
