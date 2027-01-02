/**
 * Release guards: lockfile in step, pending npm stage, real and fresh notes,
 * and the closing `--status` check.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRelease } from '../scripts/release/release.js';

const WORKFLOW = `name: Publish
on: { release: { types: [published] } }
jobs:
  publish:
    steps:
      - run: npx --yes npm@11.19.1 stage publish --access public
`;

let root;

function json(name, value) {
  writeFileSync(join(root, name), JSON.stringify(value, null, 2) + '\n');
}

function readJson(name) {
  return JSON.parse(readFileSync(join(root, name), 'utf8'));
}

function project({ version = '0.2.0', lock = version, notes = '### Added\n- Widget\n', unreleased = '' } = {}) {
  json('package.json', { name: '@example/guards', version, repository: 'https://github.com/example/guards' });
  if (lock) {
    json('package-lock.json', {
      name: '@example/guards',
      version: lock,
      lockfileVersion: 3,
      packages: { '': { name: '@example/guards', version: lock }, 'node_modules/x': { version: '9.9.9' } },
    });
  }
  const current = version === '0.1.0' ? '' : `## [${version}] - 2026-09-24\n\n${notes}\n`;
  writeFileSync(
    join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n${unreleased}\n${current}## [0.1.0] - 2026-01-01\n\n### Added\n- Initial\n`,
  );
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, '.github/workflows/publish.yml'), WORKFLOW);
}

function cli(fixtures = {}, options = {}) {
  return createRelease({
    root,
    skipRemote: true,
    fixtures: {
      npmLatest: '0.1.0',
      npmVersions: ['0.1.0'],
      gitTags: ['0.1.0'],
      githubReleases: ['0.1.0'],
      commits: ['feat: add widget'],
      dirty: false,
      currentBranch: 'release/0.2.0',
      defaultBranch: 'main',
      ...fixtures,
    },
    now: () => new Date('2026-09-24T12:00:00Z'),
    ...options,
  });
}

function run(instance, argv) {
  let out = '';
  const sink = { write: (text) => { out += text; } };
  const code = instance.run(argv, { stdout: sink, stderr: sink });
  return { code, out };
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'as-release-guards-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('package-lock.json follows the version', () => {
  it('--apply rewrites both versions of the lockfile and nothing else', () => {
    project({ version: '0.1.0', unreleased: '### Added\n- Widget\n' });
    const { out } = run(cli(), ['--apply']);
    const lock = readJson('package-lock.json');
    assert.equal(lock.version, '0.2.0');
    assert.equal(lock.packages[''].version, '0.2.0');
    assert.equal(lock.packages['node_modules/x'].version, '9.9.9');
    assert.match(out, /package-lock\.json → 0\.2\.0/);
  });

  it('--apply works without a lockfile', () => {
    project({ version: '0.1.0', lock: null, unreleased: '### Added\n- Widget\n' });
    assert.equal(run(cli(), ['--apply']).code, 0);
  });

  it('--ship refuses a lockfile left on another version', () => {
    project({ lock: '0.1.0' });
    assert.throws(() => run(cli(), ['--ship', '--dry-run']), /package-lock\.json is at 0\.1\.0.*0\.2\.0/s);
  });
});

describe('release notes are real and fresh', () => {
  it('--apply refuses an empty Unreleased section and writes nothing', () => {
    project({ version: '0.1.0' });
    const before = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    assert.throws(() => run(cli(), ['--apply']), /Unreleased.*empty/s);
    assert.equal(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), before);
    assert.equal(readJson('package.json').version, '0.1.0');
  });

  it('--ship refuses notes that are only headings', () => {
    project({ notes: '### Added\n\n### Fixed\n' });
    assert.throws(() => run(cli(), ['--ship', '--dry-run']), /notes.*0\.2\.0.*empty/is);
  });

  it('--ship refuses while Unreleased still holds notes', () => {
    project({ unreleased: '### Fixed\n- Later fix\n' });
    assert.throws(() => run(cli(), ['--ship', '--dry-run']), /Unreleased.*still/s);
  });

  it('--ship refuses notes copied from the previous version', () => {
    project({ notes: '### Added\n- Initial\n' });
    assert.throws(() => run(cli(), ['--ship', '--dry-run']), /same notes as 0\.1\.0/);
  });

  it('--ship refuses notes older than a later change, unless they were reviewed', () => {
    project();
    const late = cli({ commitsAfterNotes: ['chore: tidy', 'fix: crash on start'] });
    assert.throws(() => run(late, ['--ship', '--dry-run']), /older than.*fix: crash on start.*--notes-reviewed/s);
    assert.equal(run(late, ['--ship', '--dry-run', '--notes-reviewed']).code, 0);
    assert.equal(run(cli({ commitsAfterNotes: ['chore: tidy'] }), ['--ship', '--dry-run']).code, 0);
  });
});

describe('a build pending in the npm stage blocks the ship', () => {
  const staged = { version: '0.2.0', sha: 'abcdef1234567', status: 'completed', conclusion: 'success', url: 'https://x/1' };

  it('refuses and says how to reject it', () => {
    project();
    assert.throws(
      () => run(cli({ stageRuns: [staged] }), ['--ship', '--dry-run']),
      /0\.2\.0.*abcdef1.*activeTab=versions.*Reject.*--stage-rejected 0\.2\.0/s,
    );
  });

  it('refuses for another unpublished version and for a run in progress', () => {
    project();
    const other = { ...staged, version: '0.1.5' };
    assert.throws(() => run(cli({ stageRuns: [other] }), ['--ship', '--dry-run']), /0\.1\.5/);
    const going = { ...staged, status: 'in_progress', conclusion: '' };
    assert.throws(() => run(cli({ stageRuns: [going] }), ['--ship', '--dry-run']), /still running/);
  });

  it('a running job is not cleared by --stage-rejected', () => {
    project();
    const going = { ...staged, status: 'in_progress', conclusion: '' };
    assert.throws(
      () => run(cli({ stageRuns: [going] }), ['--ship', '--dry-run', '--stage-rejected', '0.2.0']),
      /still running/,
    );
  });

  it('accepts once the operator rejected that exact version', () => {
    project();
    const instance = cli({ stageRuns: [staged] });
    assert.equal(run(instance, ['--ship', '--dry-run', '--stage-rejected', '0.2.0']).code, 0);
    assert.throws(() => run(instance, ['--ship', '--dry-run', '--stage-rejected', '0.1.9']), /0\.2\.0/);
    assert.throws(() => run(instance, ['--ship', '--dry-run', '--stage-rejected']), /needs a version/);
  });

  it('ignores published, older and failed builds, and a GitHub-only ship', () => {
    project();
    const stageRuns = [
      { ...staged, version: '0.1.0' },
      { ...staged, version: '0.0.9' },
      { ...staged, conclusion: 'failure' },
    ];
    assert.equal(run(cli({ stageRuns }), ['--ship', '--dry-run']).code, 0);
  });
});

describe('the stage runs are read from GitHub', () => {
  function withGh(answer) {
    const calls = [];
    const sh = (cmd, argv, opts = {}) => {
      calls.push([cmd, ...argv].join(' '));
      if (cmd === 'gh' && argv[0] === 'run') return answer();
      if (cmd === 'git' && argv[0] === 'show') return JSON.stringify({ version: '0.2.0' });
      if (cmd === 'git' && argv[0] === 'symbolic-ref') return 'refs/remotes/origin/main';
      if (cmd === 'git' && argv[0] === 'rev-parse') return 'release/0.2.0';
      if (opts.allowFail) return '';
      return '';
    };
    const npmJson = () => ['0.1.0'];
    return { calls, instance: createRelease({ root, sh, npmJson, fixtures: { commits: ['feat: x'] } }) };
  }

  it('reads the version of a tag run and of a manual run', () => {
    project();
    for (const headBranch of ['v0.2.0', 'main']) {
      const { instance } = withGh(() => JSON.stringify([
        { headBranch, headSha: 'abc1234', status: 'completed', conclusion: 'success', url: 'u' },
      ]));
      assert.throws(() => run(instance, ['--ship', '--dry-run']), /0\.2\.0/);
    }
  });

  it('a workflow GitHub does not know yet has no builds', () => {
    project();
    const { instance } = withGh(() => { throw new Error('could not find any workflows named publish.yml'); });
    assert.equal(run(instance, ['--ship', '--dry-run']).code, 0);
  });

  it('refuses when GitHub cannot be asked', () => {
    project();
    const { instance } = withGh(() => { throw new Error('error connecting to api.github.com'); });
    assert.throws(() => run(instance, ['--ship', '--dry-run']), /could not read.*publish\.yml/s);
  });
});

describe('--status closes the release', () => {
  const done = {
    npmLatest: '0.2.0', npmVersions: ['0.1.0', '0.2.0'], githubReleases: ['0.1.0', '0.2.0'],
    defaultBranchVersion: '0.2.0', tagCommit: 'aaa', npmGitHead: 'aaa', commits: [],
    stageRuns: [{ version: '0.2.0', sha: 'aaa', status: 'completed', conclusion: 'success', url: 'u' }],
  };

  it('exits 0 when every item is done', () => {
    project();
    const { code, out } = run(cli(done), ['--status']);
    assert.equal(code, 0, out);
    assert.match(out, /main.*0\.2\.0/);
  });

  it('exits 3 and names each item that is missing', () => {
    project({ lock: '0.1.0' });
    const { code, out } = run(cli({
      ...done, npmLatest: '0.1.0', npmVersions: ['0.1.0'], defaultBranchVersion: '0.1.0',
      stageRuns: [{ version: '0.2.0', sha: 'aaa', status: 'completed', conclusion: 'failure', url: 'https://run/9' }],
    }), ['--status']);
    assert.equal(code, 3);
    assert.match(out, /MISSING.*main.*0\.1\.0/);
    assert.match(out, /MISSING.*package-lock/);
    assert.match(out, /MISSING.*Action.*failure.*https:\/\/run\/9/);
    assert.match(out, /MISSING.*npm/);
  });

  it('says when npm published another commit', () => {
    project();
    const { code, out } = run(cli({ ...done, npmGitHead: 'bbb' }), ['--status']);
    assert.equal(code, 3);
    assert.match(out, /MISSING.*npm.*bbb.*aaa/);
  });

  it('leaves npm and the Action out of a private package', () => {
    project();
    json('package.json', { ...readJson('package.json'), private: true });
    const { code, out } = run(cli({ ...done, npmVersions: [], stageRuns: [] }), ['--status']);
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /npm|Action/);
  });

  it('reads the default branch and the tag from git', () => {
    project();
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    const remote = mkdtempSync(join(tmpdir(), 'as-release-remote-'));
    try {
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      git('add', '.');
      git('commit', '-qm', 'feat: first');
      git('remote', 'add', 'origin', remote);
      git('push', '-q', '-u', 'origin', 'main');
      git('tag', 'v0.2.0');
      json('package.json', { ...readJson('package.json'), private: true });
      const instance = createRelease({
        root,
        sh: (cmd, argv) => {
          if (cmd === 'gh') return '[{"tagName":"v0.2.0"}]';
          try { return git(...argv).trim(); } catch { return ''; }
        },
      });
      const { code, out } = run(instance, ['--status']);
      assert.equal(code, 0, out);
      assert.match(out, /origin\/main is at 0\.2\.0/);
    } finally {
      rmSync(remote, { recursive: true, force: true });
    }
  });
});
