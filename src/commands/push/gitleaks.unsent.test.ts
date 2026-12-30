import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../../test-support/git.ts';
import { applyFiles } from '../../test-support/synced.ts';
import { type Host, makeWorld } from '../../test-support/world.ts';
import type * as scanModule from './gitleaks.scan.ts';
import type { Finding } from './gitleaks.scan.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Whether the real gitleaks can run. */
const hasGitleaks = ((): boolean => {
  try {
    execFileSync('gitleaks', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Two made-up tokens, put together at run time. */
const [ONE, TWO] = [
  'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5',
  'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
].map((body) => ['gh', 'p_', body].join(''));

describe('unsentLeak', () => {
  let tmp: string;
  let host: Host;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-unsent-'));
    host = makeWorld(tmp).makeHost('h');
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, host.home);
    vi.stubEnv('NOMAD_REPO', host.repo);
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('./gitleaks.scan.ts');
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Commit `files` by hand. */
  function commit(files: Record<string, string | null>): void {
    applyFiles(host.repo, files);
    g(['add', '-A'], host.repo);
    g(['commit', '-q', '-m', 'by hand'], host.repo);
  }
  const leak = async (): Promise<string | null> =>
    (await import('./gitleaks.unsent.ts')).unsentLeak(host.repo);

  describe.skipIf(!hasGitleaks)('with the real gitleaks', () => {
    it('passes no commits, and commits without a secret', async () => {
      expect(await leak()).toBeNull();
      commit({ 'shared/a.md': 'x\n' });
      expect(await leak()).toBeNull();
    });

    it('names a secret that a later commit takes out again', async () => {
      commit({ 'shared/a.md': `x\n${ONE}\n` });
      commit({ 'shared/a.md': 'x\n' });
      const text = await leak();
      expect(text).toMatch(/shared\/a\.md:2 {2}github-pat {2}\(commit [0-9a-f]{8}\)/);
      const sent = gitOut(['rev-parse', '@{u}'], host.repo).slice(0, 12);
      expect(text).toContain(` reset --soft ${sent}\n`);
      expect(text).not.toContain(ONE);
    });

    it.each([
      ['log.abbrevCommit', 'true'],
      ['log.date', 'relative'],
      ['log.decorate', 'full'],
      ['format.pretty', 'oneline'],
      ['log.showSignature', 'true'],
    ])('finds a secret with %s set to %s in the sync repo', async (key, value) => {
      g(['config', key, value], host.repo);
      commit({ 'shared/a.md': `${ONE}\n` });
      expect(await leak()).toContain('shared/a.md:1  github-pat');
    });

    it('names a secret in the message of a commit', async () => {
      applyFiles(host.repo, { 'shared/a.md': 'x\n' });
      g(['add', '-A'], host.repo);
      g(['commit', '-q', '-m', `use\n\n${ONE}`], host.repo);
      const text = await leak();
      expect(text).toMatch(/the message of commit [0-9a-f]{8}, line 3 {2}github-pat/);
      expect(text).not.toContain(ONE);
    });

    it('names what was added while a merge conflict was solved', async () => {
      commit({ 'shared/f.md': 'top\nbase\n' });
      g(['push', '-q', 'origin', 'main'], host.repo);
      g(['checkout', '-q', '-b', 'other'], host.repo);
      commit({ 'shared/f.md': 'top\ntheirs\n' });
      g(['push', '-q', 'origin', 'other:main'], host.repo);
      g(['checkout', '-q', 'main'], host.repo);
      commit({ 'shared/f.md': 'top\nmine\n' });
      g(['merge', '-q', '-s', 'ours', '--no-commit', 'origin/main'], host.repo);
      g(['config', 'log.diffMerges', 'first-parent'], host.repo);
      commit({ 'shared/f.md': `top\nmine\n${ONE}\ntheirs\n` });
      expect(await leak()).toContain('shared/f.md:3  github-pat');
    });

    it('stops on a file that git stores converted', async () => {
      commit({ '.gitattributes': '*.bin filter=lfs\n', 'shared/a b.bin': 'x\n' });
      const text = await leak();
      expect(text).toContain('git stores shared/a b.bin converted');
      expect(text).toContain('reset --soft');
    });

    it('names what was added in a merge, but not what the merge brings', async () => {
      g(['checkout', '-q', '-b', 'other'], host.repo);
      commit({ 'shared/theirs.md': `${ONE}\n` });
      g(['push', '-q', 'origin', 'other:main'], host.repo);
      g(['checkout', '-q', 'main'], host.repo);
      commit({ 'shared/mine.md': 'x\n' });
      g(['merge', '-q', '--no-commit', 'origin/main'], host.repo);
      g(['commit', '-q', '-m', 'merge'], host.repo);
      expect(await leak()).toBeNull();
      applyFiles(host.repo, { 'shared/added.md': `${TWO}\n` });
      g(['add', '-A'], host.repo);
      g(['commit', '-q', '--amend', '--no-edit'], host.repo);
      const text = await leak();
      expect(text).toContain('shared/added.md:1');
      expect(text).not.toContain('theirs.md');
    });
  });

  /** Replace the scans of the files and of the commit messages. */
  function fakeScan(scan: () => Finding[] | null, file: () => Finding[] | null = () => []): void {
    vi.doMock('./gitleaks.scan.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof scanModule>()),
      scanWith: scan,
      scanFile: file,
    }));
  }

  it('names in a preview of its own commits only what the preview does not scan', async () => {
    let File = 'shared/skills/s/a.md';
    fakeScan(() => {
      const Commit = gitOut(['rev-parse', 'HEAD'], host.repo);
      const at = { StartLine: 1, StartColumn: 1, EndColumn: 1, Match: '', Fingerprint: '' };
      return [{ ...at, RuleID: 'r', File, Commit }];
    });
    vi.stubEnv('NOMAD_HOST', 'h');
    const { previewUnsentLeak } = await import('./gitleaks.unsent.ts');
    applyFiles(host.repo, { 'shared/a.md': 'x\n' });
    g(['add', '-A'], host.repo);
    g(['commit', '-q', '-m', 'chore: sync from h'], host.repo);
    expect(previewUnsentLeak(host.repo)).toBeNull();
    File = 'shared/CLAUDE.md';
    const own = previewUnsentLeak(host.repo);
    expect(own).toContain('shared/CLAUDE.md:1  r');
    expect(own).toContain('the push takes them back');
    expect(own).not.toContain('reset --soft');
    File = 'shared/skills/s/a.md';
    commit({ 'shared/b.md': 'x\n' });
    const text = previewUnsentLeak(host.repo);
    expect(text).toContain('shared/skills/s/a.md:1  r');
    expect(text).toContain('reset --soft');
  });

  it('names ten places at most', async () => {
    commit({ 'shared/a.md': 'x\n' });
    const Commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: host.repo }).toString().trim();
    const at = { RuleID: 'r', File: 'shared/a.md', Match: '', Fingerprint: '', Commit };
    fakeScan(() =>
      Array.from({ length: 12 }, (_, i) => ({
        ...at,
        StartLine: i + 1,
        StartColumn: 1,
        EndColumn: 1,
      })),
    );
    const text = await leak();
    expect(text).toContain('shared/a.md:10  r');
    expect(text).not.toContain('shared/a.md:11');
    expect(text).toContain('and 2 more');
  });

  it('gives a reason when a scan fails or cannot start', async () => {
    commit({ 'shared/a.md': 'x\n' });
    fakeScan(() => null);
    expect(await leak()).toMatch(/gitleaks failed\. Nothing was sent\. To undo them/);
    vi.resetModules();
    // As when gitleaks cannot read the log.
    const at = { StartLine: 1, StartColumn: 1, EndColumn: 1, Match: '', Fingerprint: '' };
    fakeScan(() => [{ ...at, RuleID: 'r', File: 'a', Commit: 'short' }]);
    expect(await leak()).toContain('gitleaks failed');
    vi.resetModules();
    fakeScan(
      () => [],
      () => null,
    );
    expect(await leak()).toContain('gitleaks failed');
    vi.resetModules();
    const { ScanTimeout } = await import('./gitleaks.run.ts');
    fakeScan(() => {
      throw new ScanTimeout();
    });
    expect(await leak()).toContain('the secret scan was not done after');
    vi.resetModules();
    g(['branch', '--unset-upstream'], host.repo);
    const text = await leak();
    expect(text).toContain('nomad could not scan the commits');
    expect(text).not.toContain('reset --soft');
  });

  it('leaves commits before the first push to the check for those', async () => {
    const empty = join(tmp, 'empty.git');
    mkdirSync(empty);
    g(['init', '-q', '--bare', '-b', 'main'], empty);
    g(['remote', 'set-url', 'origin', empty], host.repo);
    g(['update-ref', '-d', 'refs/remotes/origin/main'], host.repo);
    expect(await leak()).toBeNull();
  });
});
