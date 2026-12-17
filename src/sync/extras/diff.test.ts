import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listDivergingFiles, listDivergingModified } from './diff.ts';

describe('listDivergingModified relative M-path output (git --name-status)', () => {
  let localDir: string;
  let repoDir: string;

  beforeEach(() => {
    localDir = mkdtempSync(join(tmpdir(), 'nomad-moddiff-local-'));
    repoDir = mkdtempSync(join(tmpdir(), 'nomad-moddiff-repo-'));
  });

  afterEach(() => {
    rmSync(localDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('returns a both-sides content divergence as a relative path with no suffix', () => {
    writeFileSync(join(localDir, 'X.md'), 'local contents\n');
    writeFileSync(join(repoDir, 'X.md'), 'repo contents\n');
    expect(listDivergingModified(localDir, repoDir)).toEqual(['X.md']);
  });

  it('preserves the nested relative path for a modified file in a subdirectory', () => {
    mkdirSync(join(localDir, 'sub'), { recursive: true });
    mkdirSync(join(repoDir, 'sub'), { recursive: true });
    writeFileSync(join(localDir, 'sub', 'Y.md'), 'local Y\n');
    writeFileSync(join(repoDir, 'sub', 'Y.md'), 'repo Y\n');
    expect(listDivergingModified(localDir, repoDir)).toEqual([join('sub', 'Y.md')]);
  });

  it('excludes local-only (D) and repo-only (A) files; keeps only the M path', () => {
    writeFileSync(join(localDir, 'both.md'), 'local\n');
    writeFileSync(join(repoDir, 'both.md'), 'repo\n');
    writeFileSync(join(localDir, 'localonly.md'), 'only local\n');
    writeFileSync(join(repoDir, 'repoonly.md'), 'only repo\n');
    const result = listDivergingModified(localDir, repoDir);
    expect(result).toEqual(['both.md']);
    expect(result?.some((p) => p.includes('localonly'))).toBe(false);
    expect(result?.some((p) => p.includes('repoonly'))).toBe(false);
  });

  it('returns [] for identical directories', () => {
    writeFileSync(join(localDir, 'same.md'), 'identical\n');
    writeFileSync(join(repoDir, 'same.md'), 'identical\n');
    expect(listDivergingModified(localDir, repoDir)).toEqual([]);
  });
});

describe('listDivergingFiles real-path output (git --name-status)', () => {
  let localDir: string;
  let repoDir: string;

  beforeEach(() => {
    localDir = mkdtempSync(join(tmpdir(), 'nomad-diff-local-'));
    repoDir = mkdtempSync(join(tmpdir(), 'nomad-diff-repo-'));
  });

  afterEach(() => {
    rmSync(localDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('returns the plain real path for a content-modified file (no /dev/null, no side suffix)', () => {
    writeFileSync(join(localDir, 'mod.txt'), 'local contents\n');
    writeFileSync(join(repoDir, 'mod.txt'), 'repo contents\n');
    const result = listDivergingFiles(localDir, repoDir);
    expect(result.some((line) => line.includes('mod.txt'))).toBe(true);
    expect(result.some((line) => line.includes('/dev/null'))).toBe(false);
    expect(result.some((line) => line.includes('(local only)'))).toBe(false);
    expect(result.some((line) => line.includes('(repo only)'))).toBe(false);
  });

  it('labels a local-only file with (local only) and never emits /dev/null', () => {
    writeFileSync(join(localDir, 'localonly.txt'), 'only local\n');
    const result = listDivergingFiles(localDir, repoDir);
    expect(
      result.some((line) => line.includes('localonly.txt') && line.endsWith('(local only)')),
    ).toBe(true);
    expect(result.some((line) => line.includes('/dev/null'))).toBe(false);
  });

  it('labels a repo-only file with (repo only) and never emits /dev/null', () => {
    writeFileSync(join(repoDir, 'repoonly.txt'), 'only repo\n');
    const result = listDivergingFiles(localDir, repoDir);
    expect(
      result.some((line) => line.includes('repoonly.txt') && line.endsWith('(repo only)')),
    ).toBe(true);
    expect(result.some((line) => line.includes('/dev/null'))).toBe(false);
  });

  it('returns [] for identical directories', () => {
    writeFileSync(join(localDir, 'same.txt'), 'identical\n');
    writeFileSync(join(repoDir, 'same.txt'), 'identical\n');
    expect(listDivergingFiles(localDir, repoDir)).toEqual([]);
  });
});

describe('divergenceCheckExtras git-diff failure modes (listDivergingFiles)', () => {
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;
  let testHome: string;
  let repoUnderHome: string;
  let projectRoot: string;
  let mapPath: string;

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-extras-diff-fail-'));
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    repoUnderHome = join(testHome, 'claude-nomad');
    projectRoot = join(testHome, 'fake-project');
    mapPath = join(repoUnderHome, 'path-map.json');
    mkdirSync(join(repoUnderHome, 'shared', 'extras'), { recursive: true });
    mkdirSync(join(projectRoot, '.planning'), { recursive: true });
    writeFileSync(join(projectRoot, '.planning', 'STATE.md'), '# local\n');
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Net for the doMock('node:child_process') sites below: an inline
    // doUnmock is skipped if an assertion throws first, so unmock here too.
    vi.doUnmock('node:child_process');
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
    rmSync(testHome, { recursive: true, force: true });
  });

  it('divergenceCheckExtras WARN interpolates the real ts into the backup path', async () => {
    // The WARN must point at the actual ~/.cache/.../<ts>/extras/ dir the next
    // pull writes to, not a literal `<ts>` placeholder.
    const sharedExtras = join(repoUnderHome, 'shared', 'extras');
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'STATE.md'), '# shared\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras } = await import('./extras.ts');
    divergenceCheckExtras('20260522-real-ts');
    const warned = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned).toContain('20260522-real-ts');
    expect(warned).not.toContain('<ts>');
  });

  it('listDivergingFiles WARNs (not silently empty) when git is not on PATH (ENOENT)', async () => {
    // A missing git binary must not silently collapse to "no diff".
    const sharedExtras = join(repoUnderHome, 'shared', 'extras');
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'STATE.md'), '# shared\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    vi.doMock('node:child_process', () => ({
      execFileSync: vi.fn(() => {
        const err = new Error('spawn git ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }),
    }));
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras } = await import('./extras.ts');
    divergenceCheckExtras('20260522-enoent-ts');
    const warned = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned).toContain('git not on PATH');
    vi.doUnmock('node:child_process');
  });

  it('listDivergingFiles WARNs (not silently empty) on unexpected git failures', async () => {
    // Symmetric to ENOENT: a git failure that is neither status === 1 (real
    // diff) nor ENOENT must still WARN rather than silently reporting no
    // divergence (e.g. status 128 from a corrupted repo state).
    const sharedExtras = join(repoUnderHome, 'shared', 'extras');
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'STATE.md'), '# shared\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    vi.doMock('node:child_process', () => ({
      execFileSync: vi.fn(() => {
        const err = new Error('git: unexpected boom') as NodeJS.ErrnoException & {
          status?: number;
        };
        err.status = 128; // status != 1 AND code !== 'ENOENT': fall-through branch.
        throw err;
      }),
    }));
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras } = await import('./extras.ts');
    divergenceCheckExtras('20260522-git-fail-ts');
    const warned = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned).toContain('divergence check failed');
    expect(warned).toContain('git: unexpected boom');
    vi.doUnmock('node:child_process');
  });

  it('listDivergingFiles WARNs with the thrown value when git throws a non-Error', async () => {
    // A thrown non-Error has no message, so the WARN falls back to String(err).
    const sharedExtras = join(repoUnderHome, 'shared', 'extras');
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'STATE.md'), '# shared\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    vi.doMock('node:child_process', () => ({
      execFileSync: vi.fn(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'plain string failure';
      }),
    }));
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras } = await import('./extras.ts');
    divergenceCheckExtras('20260923-non-error-ts');
    const warned = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned).toContain('divergence check failed');
    expect(warned).toContain('plain string failure');
    vi.doUnmock('node:child_process');
  });

  /** Map project foo's `.planning` to a synced copy that differs from the local one. */
  function mapPlanning(): void {
    const sharedExtras = join(repoUnderHome, 'shared', 'extras');
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'STATE.md'), '# shared\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
  }

  /** Make every git call fail the way a timeout or a broken git does. */
  function failGit(): void {
    vi.doMock('node:child_process', () => ({
      execFileSync: vi.fn(() => {
        const err = new Error('spawnSync git ETIMEDOUT') as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        throw err;
      }),
    }));
  }

  it('listDivergingModified returns null, not [], when the check cannot run', async () => {
    failGit();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { listDivergingModified: modified, listDivergingFiles: files } =
      await import('./diff.ts');
    expect(modified(join(projectRoot, '.planning'), repoUnderHome)).toBeNull();
    expect(files(join(projectRoot, '.planning'), repoUnderHome)).toEqual([]);
  });

  it('gives the pull comparison 60 s and keeps 3 s for the doctor one', async () => {
    const calls: number[] = [];
    const buffers: number[] = [];
    vi.doMock('node:child_process', () => ({
      execFileSync: vi.fn(
        (_cmd: string, _args: string[], opts: { timeout: number; maxBuffer: number }) => {
          calls.push(opts.timeout);
          buffers.push(opts.maxBuffer);
          return Buffer.from('');
        },
      ),
    }));
    const { listDivergingModified: modified, listDivergingFiles: files } =
      await import('./diff.ts');
    modified(projectRoot, repoUnderHome);
    files(projectRoot, repoUnderHome);
    expect(calls).toEqual([60_000, 3_000]);
    // Room for a line per differing file in a large folder (the default is 1 MiB).
    expect(buffers).toEqual([256 * 1024 * 1024, 256 * 1024 * 1024]);
  });

  it('pull keeps local .planning edits when the comparison fails', async () => {
    mapPlanning();
    failGit();
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { remapExtrasPull } = await import('./extras.ts');
    remapExtrasPull('20261217-diff-fails');
    expect(readFileSync(join(projectRoot, '.planning', 'STATE.md'), 'utf8')).toBe('# local\n');
    const warned = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned).toContain('did not copy synced changes into');
  });

  it('a skipped folder is not reported as pulled, and the comparison runs once', async () => {
    mapPlanning();
    let gitCalls = 0;
    vi.doMock('node:child_process', () => ({
      execFileSync: vi.fn(() => {
        gitCalls += 1;
        const err = new Error('spawnSync git ETIMEDOUT') as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        throw err;
      }),
    }));
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras, remapExtrasPull } = await import('./extras.ts');
    divergenceCheckExtras('20261217-once');
    const result = remapExtrasPull('20261217-once');
    expect(result.pulled).toEqual([]);
    expect(gitCalls).toBe(1);
    const warned = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned.split('divergence check failed').length - 1).toBe(1);
  });

  it('the pull preview does not blame the comparison for a root CLAUDE.md', async () => {
    const sharedExtras = join(repoUnderHome, 'shared', 'extras');
    mkdirSync(join(sharedExtras, 'foo'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', 'CLAUDE.md'), 'shared\n');
    writeFileSync(join(projectRoot, 'CLAUDE.md'), 'local\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['CLAUDE.md'] },
      }) + '\n',
    );
    failGit();
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras } = await import('./extras.ts');
    divergenceCheckExtras('20261217-root-preview', undefined, true);
    const dry = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(dry).not.toContain('pull would not copy');
  });

  it('pull still copies a .planning folder that does not exist locally yet', async () => {
    mapPlanning();
    rmSync(join(projectRoot, '.planning'), { recursive: true, force: true });
    failGit();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { remapExtrasPull } = await import('./extras.ts');
    remapExtrasPull('20261217-fresh-folder');
    expect(readFileSync(join(projectRoot, '.planning', 'STATE.md'), 'utf8')).toBe('# shared\n');
  });

  it('the pull preview does not promise to leave a .claude extra unchanged', async () => {
    const sharedExtras = join(repoUnderHome, 'shared', 'extras');
    mkdirSync(join(sharedExtras, 'foo', '.claude'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.claude', 'a.md'), 'shared\n');
    mkdirSync(join(projectRoot, '.claude'), { recursive: true });
    writeFileSync(join(projectRoot, '.claude', 'a.md'), 'local\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.claude'] },
      }) + '\n',
    );
    failGit();
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras } = await import('./extras.ts');
    divergenceCheckExtras('20261217-claude-preview', undefined, true);
    const dry = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(dry).toContain('divergence check failed');
    expect(dry).not.toContain('pull would not copy');
  });

  it('the pull preview says the folder would be left unchanged; the real check does not', async () => {
    mapPlanning();
    failGit();
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { divergenceCheckExtras } = await import('./extras.ts');
    divergenceCheckExtras('20261217-preview', undefined, true);
    const dry = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(dry).toContain('pull would not copy synced changes into');
    warnSpy.mockClear();
    divergenceCheckExtras('20261217-wet');
    const wet = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(wet).not.toContain('pull would not copy');
  });
});
