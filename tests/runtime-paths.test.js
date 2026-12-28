import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { pathToFileURL } from 'node:url';
import { isDirectExecution } from '../src/runtime-paths.js';

describe('isDirectExecution', () => {
  it('is true when the entry path is the module itself', () => {
    const moduleUrl = pathToFileURL('/srv/tools/script.js').href;

    const direct = isDirectExecution(moduleUrl, '/srv/tools/script.js');

    assert.equal(direct, true);
  });

  it('is true for an entry path with a space in it', () => {
    const moduleUrl = pathToFileURL('/srv/my tools/script.js').href;

    const direct = isDirectExecution(moduleUrl, '/srv/my tools/script.js');

    assert.equal(direct, true);
  });

  it('is false when the entry path is another file', () => {
    const moduleUrl = pathToFileURL('/srv/tools/script.js').href;

    const direct = isDirectExecution(moduleUrl, '/srv/tools/other.js');

    assert.equal(direct, false);
  });

  it('is false when there is no entry path', () => {
    const moduleUrl = pathToFileURL('/srv/tools/script.js').href;

    const direct = isDirectExecution(moduleUrl, undefined);

    assert.equal(direct, false);
  });
});
