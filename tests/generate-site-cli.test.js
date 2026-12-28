import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { listFilesRecursive, main } from '../scripts/generate-site.js';
import { REPO_ROOT, captureOutput, copyRepoPaths } from './helpers/cli-project.js';

// The committed site/dist is the known-good build: check-site keeps it in sync.
const COMMITTED_DIST = join(REPO_ROOT, 'site', 'dist');
const COMMITTED_FILES = listFilesRecursive(COMMITTED_DIST);
const COMMITTED_PAGES = COMMITTED_FILES.filter((path) => path.endsWith('.html')).length;

const VALID_GUIDE = {
  title: 'Guide',
  one_liner: 'One line',
  entities: [{ name: 'plan' }],
  lifecycle_spine: ['draft'],
  can: ['plan'],
  cannot: ['deploy'],
  command_groups: [{ name: 'core' }],
};

describe('generate-site CLI', () => {
  let projectRoot;
  let distDir;

  beforeEach(() => {
    projectRoot = copyRepoPaths(['meta', 'site/assets', 'package.json'], 'site-cli-');
    distDir = join(projectRoot, 'site', 'dist');
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function run(args) {
    const output = captureOutput();
    const code = main({ args, projectRoot, out: output.out });
    return { code, stdout: output.stdout(), stderr: output.stderr() };
  }

  function writeGuide(guide) {
    mkdirSync(join(projectRoot, 'meta', 'product'), { recursive: true });
    writeFileSync(join(projectRoot, 'meta', 'product', 'project-guide.yaml'), stringify(guide));
  }

  it('writes site/dist and reports the page count', () => {
    const result = run([]);

    assert.equal(result.code, 0);
    assert.equal(result.stdout, `✓ site/dist generated (${COMMITTED_PAGES} HTML pages + assets/ds.css)`);
    assert.deepEqual(listFilesRecursive(distDir), COMMITTED_FILES);
    for (const path of COMMITTED_FILES) {
      assert.equal(readFileSync(join(distDir, path), 'utf8'), readFileSync(join(COMMITTED_DIST, path), 'utf8'), path);
    }
  });

  it('passes --check when site/dist is in sync', () => {
    cpSync(COMMITTED_DIST, distDir, { recursive: true });

    const result = run(['--check']);

    assert.equal(result.code, 0);
    assert.equal(result.stderr, '');
  });

  it('fails --check and names a file that should not be in site/dist', () => {
    cpSync(COMMITTED_DIST, distDir, { recursive: true });
    writeFileSync(join(distDir, 'stray.html'), '<p>stray</p>');

    const result = run(['--check']);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /^ {2}extra: stray\.html$/m);
  });

  it('exits 2 when the catalog is missing', () => {
    rmSync(join(projectRoot, 'meta', 'catalog.yaml'));

    const result = run([]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /^ERROR: catalog not found: /);
  });

  it('exits 2 when the design-system stylesheet is missing', () => {
    rmSync(join(projectRoot, 'site', 'assets', 'ds.css'));

    const result = run([]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /^ERROR: DS assets missing: /);
  });

  const badGuides = [
    { name: 'is not an object', guide: ['a'], error: /project-guide\.yaml must parse to an object/ },
    { name: 'lacks a required field', guide: { ...VALID_GUIDE, title: undefined }, error: /project-guide\.yaml missing required field: title/ },
    { name: 'has an empty list', guide: { ...VALID_GUIDE, entities: [] }, error: /project-guide\.yaml entities must be a non-empty array/ },
  ];
  for (const { name, guide, error } of badGuides) {
    it(`exits 1 when project-guide.yaml ${name}`, () => {
      const cleaned = Array.isArray(guide) ? guide : JSON.parse(JSON.stringify(guide));
      writeGuide(cleaned);

      const result = run([]);

      assert.equal(result.code, 1);
      assert.match(result.stderr, error);
    });
  }
});
