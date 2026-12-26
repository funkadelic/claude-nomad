import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { cmdEject, ejectChecklist, ejectNames, errMessage, previewMaterialize } from './eject.ts';
import {
  backupBase,
  crashDir,
  manifestPath,
  settingsWrittenPath,
  sharedBaselinePath,
  syncedRecordPath,
  type PathMap,
} from '../core/config.ts';
import { stubPlatform } from '../test-support/platform.ts';

// Windows chmod only toggles the read-only attribute: a 0o500 dir still
// accepts writes and a 0o000 file stays readable, so chmod-based
// EACCES-injection assertions cannot hold on win32.
const isWin = process.platform === 'win32';

/**
 * Helper: create a temp directory pair (claudeHome + repoHome) for each test.
 */
function makeTempRoots(): { claudeHome: string; repoHome: string } {
  const base = mkdtempSync(join(tmpdir(), 'nomad-eject-'));
  const claudeHome = join(base, 'claude');
  const repoHome = join(base, 'repo');
  mkdirSync(claudeHome, { recursive: true });
  mkdirSync(join(repoHome, 'shared'), { recursive: true });
  return { claudeHome, repoHome };
}

/**
 * Helper: write a real file in repoHome/shared/<name> and symlink
 * claudeHome/<name> to it. Returns the shared target path.
 */
function makeLinkedFile(
  claudeHome: string,
  repoHome: string,
  name: string,
  content = 'content',
): string {
  const target = join(repoHome, 'shared', name);
  writeFileSync(target, content);
  symlinkSync(target, join(claudeHome, name));
  return target;
}

/**
 * Helper: write a real directory in repoHome/shared/<name> with nested files,
 * and symlink claudeHome/<name> to it. Returns the target and nested file paths.
 */
function makeLinkedDir(
  claudeHome: string,
  repoHome: string,
  name: string,
): { target: string; nestedFile: string } {
  const target = join(repoHome, 'shared', name);
  mkdirSync(target, { recursive: true });
  const nestedFile = join(target, 'nested.md');
  writeFileSync(nestedFile, `# ${name}`);
  symlinkSync(target, join(claudeHome, name));
  return { target, nestedFile };
}

/**
 * Snapshot the mtimes of all direct children of a directory. Used to assert
 * repoHome is untouched after eject.
 */
function snapshotDir(dir: string): Map<string, number> {
  const entries = readdirSync(dir, { withFileTypes: true });
  const map = new Map<string, number>();
  for (const e of entries) {
    const p = join(dir, e.name);
    try {
      map.set(e.name, lstatSync(p).mtimeMs);
    } catch {
      map.set(e.name, -1);
    }
  }
  return map;
}

/**
 * Collect all console.log calls into a single newline-joined string.
 */
function allLogs(spy: MockInstance<(msg: string) => void>): string {
  return spy.mock.calls.map((c) => c[0]).join('\n');
}

describe('cmdEject', () => {
  const realPlatform = process.platform;
  let logSpy: MockInstance<(msg: string) => void>;
  let errSpy: MockInstance<(msg: string) => void>;
  let exitSpy: MockInstance<(code?: string | number | null) => never>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation((_msg: string) => undefined);
    errSpy = vi.spyOn(console, 'error').mockImplementation((_msg: string) => undefined);
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null): never => {
        throw new Error(`process.exit(${String(code ?? 'undefined')})`);
      });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('default roots: bare cmdEject resolves claudeHome/repoHome from the env at call time', () => {
    const originalHome = process.env.HOME;
    const originalNomadRepo = process.env.NOMAD_REPO;
    // Build a HOME/.claude + NOMAD_REPO pair so the parameter default
    // (defaultEjectRoots) resolves to these temp roots.
    const base = mkdtempSync(join(tmpdir(), 'nomad-eject-defaults-'));
    const home = join(base, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'shared'), { recursive: true });
    makeLinkedFile(join(home, '.claude'), repo, 'CLAUDE.md', 'via defaults');
    process.env.HOME = home;
    process.env.NOMAD_REPO = repo;
    try {
      cmdEject({ dryRun: true });
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('would materialize: CLAUDE.md'));
      // dry-run: the symlink is untouched.
      expect(lstatSync(join(home, '.claude', 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    } finally {
      process.env.HOME = originalHome;
      if (originalNomadRepo === undefined) delete process.env.NOMAD_REPO;
      else process.env.NOMAD_REPO = originalNomadRepo;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('materialize: symlinked file becomes a real file with target contents', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md', 'hello world');

    cmdEject({}, { claudeHome, repoHome });

    const linkPath = join(claudeHome, 'CLAUDE.md');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(linkPath, 'utf8')).toBe('hello world');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('ejected: CLAUDE.md'));
  });

  it('materialize dir: symlinked directory becomes a real directory tree', () => {
    // skills is no longer in SHARED_LINKS (copy-synced); use commands instead.
    const { claudeHome, repoHome } = makeTempRoots();
    const { nestedFile } = makeLinkedDir(claudeHome, repoHome, 'commands');

    cmdEject({}, { claudeHome, repoHome });

    const linkPath = join(claudeHome, 'commands');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(linkPath).isDirectory()).toBe(true);
    const nestedContents = readFileSync(join(claudeHome, 'commands', 'nested.md'), 'utf8');
    expect(nestedContents).toBe('# commands');
    expect(readFileSync(nestedFile, 'utf8')).toBe('# commands');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('ejected: commands'));
  });

  it.skipIf(isWin)('skip-real: already-real file is left untouched and reported', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    const realPath = join(claudeHome, 'CLAUDE.md');
    writeFileSync(realPath, 'already real');

    cmdEject({}, { claudeHome, repoHome });

    expect(lstatSync(realPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(realPath, 'utf8')).toBe('already real');
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('skipped (not a symlink): CLAUDE.md'),
    );
  });

  it('skip-absent: absent name is reported as skipped and not created', () => {
    const { claudeHome, repoHome } = makeTempRoots();

    cmdEject({}, { claudeHome, repoHome });

    expect(existsSync(join(claudeHome, 'CLAUDE.md'))).toBe(false);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('skipped (absent): CLAUDE.md'));
  });

  it('dangling FAIL: aborts with exit 1 before any mutation', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    // Dangling: target does not exist
    symlinkSync(join(repoHome, 'shared', 'CLAUDE.md'), join(claudeHome, 'CLAUDE.md'));
    // Valid symlink that must NOT be materialized (abort precedes all mutation)
    makeLinkedFile(claudeHome, repoHome, 'my-statusline.cjs', 'module.exports = {}');

    expect(() => cmdEject({}, { claudeHome, repoHome })).toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('dangling'));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('nomad pull'));
    // my-statusline.cjs must still be a symlink
    expect(lstatSync(join(claudeHome, 'my-statusline.cjs')).isSymbolicLink()).toBe(true);
  });

  it('dangling FAIL: error message includes the dangling name', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    symlinkSync('/nonexistent/CLAUDE.md', join(claudeHome, 'CLAUDE.md'));

    expect(() => cmdEject({}, { claudeHome, repoHome })).toThrow('process.exit(1)');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('CLAUDE.md'));
  });

  it('dangling FAIL for a refused name: nomad pull cannot restore it, so the message says so instead', () => {
    // Refused entries are excluded from nomad pull's sync, so the base
    // case's "run nomad pull first" advice would send the user in a circle:
    // pull would never restore this link, and the next eject aborts again.
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(
      join(repoHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: ['credentials'] }),
    );
    symlinkSync(join(repoHome, 'shared', 'credentials'), join(claudeHome, 'credentials'));

    expect(() => cmdEject({}, { claudeHome, repoHome })).toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('credentials'));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('nomad cannot restore'));
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('nomad pull'));
  });

  it('dangling FAIL reports both a base and a refused name with their own instructions', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(
      join(repoHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: ['credentials'] }),
    );
    symlinkSync('/nonexistent/CLAUDE.md', join(claudeHome, 'CLAUDE.md'));
    symlinkSync(join(repoHome, 'shared', 'credentials'), join(claudeHome, 'credentials'));

    expect(() => cmdEject({}, { claudeHome, repoHome })).toThrow('process.exit(1)');
    const baseCall = errSpy.mock.calls.find(
      (c) => c[0].includes('CLAUDE.md') && c[0].includes('nomad pull'),
    );
    const refusedCall = errSpy.mock.calls.find(
      (c) => c[0].includes('credentials') && c[0].includes('nomad cannot restore'),
    );
    expect(baseCall).toBeDefined();
    expect(refusedCall).toBeDefined();
  });

  it.skipIf(isWin)(
    'dry-run: skip-real names are reported as not-a-symlink in dry-run output',
    () => {
      const { claudeHome, repoHome } = makeTempRoots();
      writeFileSync(join(claudeHome, 'CLAUDE.md'), 'already real');

      cmdEject({ dryRun: true }, { claudeHome, repoHome });

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('skipped (not a symlink): CLAUDE.md'),
      );
      // File must be unchanged
      expect(readFileSync(join(claudeHome, 'CLAUDE.md'), 'utf8')).toBe('already real');
    },
  );

  it('dry-run: logs would-materialize without mutating symlinks', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md', 'dry content');

    cmdEject({ dryRun: true }, { claudeHome, repoHome });

    expect(lstatSync(join(claudeHome, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('would materialize: CLAUDE.md'));
  });

  it('dry-run: prints the checklist', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md');

    cmdEject({ dryRun: true }, { claudeHome, repoHome });

    const out = allLogs(logSpy);
    expect(out).toContain('npm uninstall -g claude-nomad');
    expect(out).toContain('NOMAD_HOST');
  });

  it('live: prints the checklist after materialization', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md');

    cmdEject({}, { claudeHome, repoHome });

    const out = allLogs(logSpy);
    expect(out).toContain('npm uninstall -g claude-nomad');
    expect(out).toContain('NOMAD_HOST');
  });

  it('repo-untouched: repoHome/shared files are not mutated after live eject', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md', 'original');
    makeLinkedDir(claudeHome, repoHome, 'commands');

    const before = snapshotDir(join(repoHome, 'shared'));
    cmdEject({}, { claudeHome, repoHome });
    const after = snapshotDir(join(repoHome, 'shared'));

    for (const [name, mtime] of before) {
      expect(after.get(name)).toBe(mtime);
    }
  });

  it('ejectChecklist() export contains npm uninstall and NOMAD_HOST items', () => {
    expect(ejectChecklist()).toContain('npm uninstall -g claude-nomad');
    expect(ejectChecklist()).toContain('NOMAD_HOST');
    expect(ejectChecklist()).toContain('NOMAD_REPO');
  });

  it('ejectChecklist() points at the folder that holds every nomad cache path', () => {
    const printed = dirname(backupBase());
    // The checklist prints forward slashes on win32 (see the Git Bash test below).
    expect(ejectChecklist().endsWith(`rm -rf '${printed.replaceAll(sep, '/')}'`)).toBe(true);
    for (const p of [
      backupBase(),
      crashDir(),
      manifestPath(),
      sharedBaselinePath(),
      syncedRecordPath(),
      settingsWrittenPath(),
    ]) {
      expect(p.startsWith(printed + sep)).toBe(true);
    }
  });

  it('ejectChecklist() prints forward slashes on win32 so Git Bash keeps the path', () => {
    const originalProfile = process.env.USERPROFILE;
    process.env.USERPROFILE = String.raw`C:\Users\me`;
    stubPlatform('win32');
    try {
      expect(ejectChecklist()).toContain(`rm -rf 'C:/Users/me/.cache/claude-nomad'`);
    } finally {
      stubPlatform(realPlatform);
      if (originalProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalProfile;
    }
  });

  it('ejectChecklist() prints a path with a hidden character as a command that still works', () => {
    const originalRepo = process.env.NOMAD_REPO;
    process.env.NOMAD_REPO = '/tmp/a\u200db';
    try {
      expect(ejectChecklist()).toContain(String.raw`rm -rf $'/tmp/a\342\200\215b'`);
    } finally {
      if (originalRepo === undefined) delete process.env.NOMAD_REPO;
      else process.env.NOMAD_REPO = originalRepo;
    }
  });

  it('ejectChecklist() single-quotes paths so shell syntax in them stays literal', () => {
    const originalRepo = process.env.NOMAD_REPO;
    process.env.NOMAD_REPO = '/tmp/a$b`c"d\'e';
    try {
      expect(ejectChecklist()).toContain(`rm -rf '/tmp/a$b\`c"d'\\''e'`);
    } finally {
      if (originalRepo === undefined) delete process.env.NOMAD_REPO;
      else process.env.NOMAD_REPO = originalRepo;
    }
  });

  describe('host sync records', () => {
    const cacheDirs: string[] = [];
    afterEach(() => {
      for (const d of cacheDirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    /** A cache dir holding the per-host records plus a backup snapshot. */
    function makeCache(): { cacheDir: string; records: string[]; backup: string } {
      const cacheDir = mkdtempSync(join(tmpdir(), 'nomad-eject-cache-'));
      cacheDirs.push(cacheDir);
      const records = [
        settingsWrittenPath(),
        sharedBaselinePath(),
        syncedRecordPath(),
        manifestPath(),
      ].map((p) => join(cacheDir, basename(p)));
      for (const r of records) writeFileSync(r, '{}');
      const backup = join(cacheDir, 'backup', '20260101-000000');
      mkdirSync(backup, { recursive: true });
      return { cacheDir, records, backup };
    }

    it('live: removes every record and leaves the backups alone', () => {
      const { claudeHome, repoHome } = makeTempRoots();
      const { cacheDir, records, backup } = makeCache();
      cmdEject({}, { claudeHome, repoHome, cacheDir });
      for (const r of records) expect(existsSync(r)).toBe(false);
      expect(existsSync(backup)).toBe(true);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('removed sync record:'));
    });

    it('live: removes the note of a pull that stopped', () => {
      const { claudeHome, repoHome } = makeTempRoots();
      const note = join(repoHome, '.git', 'info', 'nomad-unsaved-pull');
      mkdirSync(dirname(note), { recursive: true });
      writeFileSync(note, '');
      cmdEject({ dryRun: true }, { claudeHome, repoHome });
      expect(existsSync(note)).toBe(true);
      cmdEject({}, { claudeHome, repoHome });
      expect(existsSync(note)).toBe(false);
    });

    it('live: a record that is already gone is skipped quietly', () => {
      const { claudeHome, repoHome } = makeTempRoots();
      const { cacheDir, records } = makeCache();
      rmSync(records[0]);
      cmdEject({}, { claudeHome, repoHome, cacheDir });
      for (const r of records.slice(1)) expect(existsSync(r)).toBe(false);
      expect(errSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(`removed sync record: ${records[0]}`),
      );
    });

    it('dry run: lists the records and removes none', () => {
      const { claudeHome, repoHome } = makeTempRoots();
      const { cacheDir, records } = makeCache();
      rmSync(records[0]);
      cmdEject({ dryRun: true }, { claudeHome, repoHome, cacheDir });
      for (const r of records.slice(1)) expect(existsSync(r)).toBe(true);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('would remove sync record:'));
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining(records[0]));
    });

    it('a record that cannot be removed warns and eject still finishes', () => {
      const { claudeHome, repoHome } = makeTempRoots();
      const { cacheDir, records } = makeCache();
      // A directory in the record's place: rmSync without recursive refuses it.
      rmSync(records[0]);
      mkdirSync(join(records[0], 'x'), { recursive: true });
      cmdEject({}, { claudeHome, repoHome, cacheDir });
      expect(existsSync(records[1])).toBe(false);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('delete it by hand'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Manual steps remaining'));
    });

    it('without a cacheDir root, touches no cache at all', () => {
      const { claudeHome, repoHome } = makeTempRoots();
      cmdEject({}, { claudeHome, repoHome });
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('sync record'));
    });
  });

  it('tally: live run logs a materialized/skipped summary before the checklist', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md', 'one');
    writeFileSync(join(claudeHome, 'my-statusline.cjs'), 'real'); // skip-real

    cmdEject({}, { claudeHome, repoHome });

    const out = allLogs(logSpy);
    expect(out).toContain('materialized 1, skipped');
    // Tally precedes the checklist.
    expect(out.indexOf('materialized 1, skipped')).toBeLessThan(
      out.indexOf('npm uninstall -g claude-nomad'),
    );
  });

  it('unmanaged target: symlink pointing outside shared/ is left untouched and reported', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    // Real target OUTSIDE repoHome/shared/.
    const outside = join(repoHome, 'elsewhere.md');
    writeFileSync(outside, 'not ours');
    symlinkSync(outside, join(claudeHome, 'CLAUDE.md'));

    cmdEject({}, { claudeHome, repoHome });

    const linkPath = join(claudeHome, 'CLAUDE.md');
    // Still a symlink; nothing was materialized.
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('skipped (not a nomad-managed target): CLAUDE.md'),
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('materialized 0, skipped'));
  });

  it('unmanaged target dry-run: outside-shared symlink prints the skip line, not would-materialize', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    const outside = join(repoHome, 'elsewhere.md');
    writeFileSync(outside, 'not ours');
    symlinkSync(outside, join(claudeHome, 'CLAUDE.md'));

    cmdEject({ dryRun: true }, { claudeHome, repoHome });

    const out = allLogs(logSpy);
    expect(out).toContain('skipped (not a nomad-managed target): CLAUDE.md');
    expect(out).not.toContain('would materialize: CLAUDE.md');
  });

  it('shared/ missing: FATAL with a nomad pull hint', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md', 'x');
    // Remove shared/ AFTER the symlink resolves through it for classify... but
    // classify resolves through shared, so to keep the link non-dangling we
    // point CLAUDE.md at a target outside shared, then delete shared so its
    // realpath fails. Simpler: delete shared and point the link elsewhere.
    rmSync(join(claudeHome, 'CLAUDE.md'));
    rmSync(join(repoHome, 'shared'), { recursive: true, force: true });
    const elsewhere = join(repoHome, 'real.md');
    writeFileSync(elsewhere, 'x');
    symlinkSync(elsewhere, join(claudeHome, 'CLAUDE.md'));

    expect(() => cmdEject({}, { claudeHome, repoHome })).toThrow(
      /cannot resolve.*shared.*repo checkout incomplete/,
    );
  });

  it.skipIf(isWin)(
    'live fs fault: read-only claudeHome aborts with a FATAL naming the failed entry',
    () => {
      const { claudeHome, repoHome } = makeTempRoots();
      makeLinkedFile(claudeHome, repoHome, 'CLAUDE.md', 'one');
      // Make claudeHome read-only so the sibling temp copy (cpSync) fails EACCES.
      chmodSync(claudeHome, 0o500);
      try {
        expect(() => cmdEject({}, { claudeHome, repoHome })).toThrow('process.exit(1)');
        expect(errSpy).toHaveBeenCalledWith(
          expect.stringContaining('failed to materialize CLAUDE.md'),
        );
        expect(errSpy).toHaveBeenCalledWith(
          expect.stringContaining('already materialized: (none)'),
        );
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('do NOT delete'));
        expect(exitSpy).toHaveBeenCalledWith(1);
      } finally {
        chmodSync(claudeHome, 0o700);
      }
    },
  );

  it.skipIf(isWin)(
    'live fs fault: reports already-materialized names completed before the failure',
    () => {
      const { claudeHome, repoHome } = makeTempRoots();
      // Use sharedDirs to control ordering: allSharedLinks puts SHARED_LINKS
      // first; CLAUDE.md materializes, then a later name fails. Point a later
      // managed name at a target we make unreadable so cpSync dereference fails.
      // skills is no longer in SHARED_LINKS (copy-synced); use commands instead.
      const okTarget = join(repoHome, 'shared', 'CLAUDE.md');
      writeFileSync(okTarget, 'ok');
      symlinkSync(okTarget, join(claudeHome, 'CLAUDE.md'));
      const badTarget = join(repoHome, 'shared', 'commands');
      mkdirSync(badTarget, { recursive: true });
      const badNested = join(badTarget, 'secret.md');
      writeFileSync(badNested, 'x');
      symlinkSync(badTarget, join(claudeHome, 'commands'));
      chmodSync(badNested, 0o000); // unreadable; dereference copy fails

      try {
        expect(() => cmdEject({}, { claudeHome, repoHome })).toThrow('process.exit(1)');
        expect(errSpy).toHaveBeenCalledWith(
          expect.stringContaining('failed to materialize commands'),
        );
        expect(errSpy).toHaveBeenCalledWith(
          expect.stringContaining('already materialized: CLAUDE.md'),
        );
      } finally {
        chmodSync(badNested, 0o600);
      }
    },
  );

  it('errMessage: extracts .message from Error and String-coerces non-Error throws', () => {
    expect(errMessage(new Error('boom'))).toBe('boom');
    expect(errMessage('plain string')).toBe('plain string');
    expect(errMessage(42)).toBe('42');
  });

  it('previewMaterialize TOCTOU: missing linkPath degrades to a re-classify hint', () => {
    const { repoHome } = makeTempRoots();
    const sharedRoot = join(repoHome, 'shared');
    // linkPath does not exist -> realpathSync throws -> degraded message.
    previewMaterialize('CLAUDE.md', join(repoHome, 'gone', 'CLAUDE.md'), sharedRoot);

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('would materialize: CLAUDE.md (target now unresolvable'),
    );
  });

  it('sharedDirs extra: a sharedDirs entry is materialized like a built-in name', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(
      join(repoHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: ['get-shit-done'] }),
    );
    const gsdTarget = join(repoHome, 'shared', 'get-shit-done');
    mkdirSync(gsdTarget, { recursive: true });
    writeFileSync(join(gsdTarget, 'README.md'), '# GSD');
    symlinkSync(gsdTarget, join(claudeHome, 'get-shit-done'));

    cmdEject({}, { claudeHome, repoHome });

    const ejected = join(claudeHome, 'get-shit-done');
    expect(lstatSync(ejected).isSymbolicLink()).toBe(false);
    expect(lstatSync(ejected).isDirectory()).toBe(true);
    expect(readFileSync(join(ejected, 'README.md'), 'utf8')).toBe('# GSD');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('ejected: get-shit-done'));
  });

  it('already-materialized credential-shaped entry is still dereferenced into a real directory', () => {
    // The guard refuses this name for sync, but a host that adopted it under
    // the older, looser guard still has the symlink. Eject must materialize it
    // before the user is told the repo is safe to delete.
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(
      join(repoHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: ['credentials'] }),
    );
    const target = join(repoHome, 'shared', 'credentials');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'token.txt'), 'kept');
    symlinkSync(target, join(claudeHome, 'credentials'));

    cmdEject({}, { claudeHome, repoHome });

    const ejected = join(claudeHome, 'credentials');
    expect(lstatSync(ejected).isSymbolicLink()).toBe(false);
    expect(lstatSync(ejected).isDirectory()).toBe(true);
    expect(readFileSync(join(ejected, 'token.txt'), 'utf8')).toBe('kept');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('ejected: credentials'));
  });

  it.each(['Plans', 'Agents', 'Settings.local.json'])(
    'already-materialized %s is still dereferenced after the guard started folding case',
    (name) => {
      // The guard folds case, so these are refused now but were accepted (and
      // symlinked) by an older nomad. Gating the widening on the credential
      // shape alone would strand them: skipped silently, then the user is told
      // the repo is safe to delete and the symlink dangles.
      const { claudeHome, repoHome } = makeTempRoots();
      writeFileSync(
        join(repoHome, 'path-map.json'),
        JSON.stringify({ projects: {}, sharedDirs: [name] }),
      );
      const target = join(repoHome, 'shared', name);
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'kept.txt'), 'kept');
      symlinkSync(target, join(claudeHome, name));

      cmdEject({}, { claudeHome, repoHome });

      const ejected = join(claudeHome, name);
      expect(lstatSync(ejected).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(ejected, 'kept.txt'), 'utf8')).toBe('kept');
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(`ejected: ${name}`));
      // The reconciliation line MUST fire here: allSharedLinks already printed
      // "rejected ...; skipping" for this name, and eject is about to do the
      // opposite. Without this the loop could be deleted and stay green.
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(`processing rejected entry already present on this host: ${name}`),
      );
    },
  );

  it('does not claim the host has a refused name that was never materialized', () => {
    // Configured but absent: the reconciliation line asserts the entry is
    // already present on this host, which would be false here.
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(
      join(repoHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: ['credentials'] }),
    );

    cmdEject({}, { claudeHome, repoHome });

    expect(allLogs(logSpy)).not.toContain('processing rejected entry already present');
  });

  it('a non-string sharedDirs entry is never enumerated', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(
      join(repoHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: [42] }),
    );

    // Assert on the enumeration itself, not on an output line: "ejected: 42"
    // is absent whether or not 42 was enumerated, since an absent name is
    // reported as skipped either way.
    expect(ejectNames({ projects: {}, sharedDirs: [42] } as unknown as PathMap)).not.toContain(42);
    expect(ejectNames({ projects: {}, sharedDirs: [42] } as unknown as PathMap)).toEqual(
      ejectNames({ projects: {} }),
    );

    cmdEject({}, { claudeHome, repoHome });
    // A bare '42' assertion risks a false pass from an unrelated digit (a temp
    // dir name, PID, or timestamp in the same log). '42' is absent from
    // claudeHome, so a coercion regression would print this exact fragment.
    expect(allLogs(logSpy)).not.toContain('skipped (absent): 42');
  });

  it('enumerates a trailing-dot name on every platform, where an older nomad could have symlinked it', () => {
    expect(ejectNames({ projects: {}, sharedDirs: ['mytools.'] })).toContain('mytools.');
  });

  it('also enumerates a trailing-dot name on win32, where it is a real, distinct name', () => {
    // A trailing-dot name is refused (git for Windows cannot create or check
    // it out), but a name this host ALREADY has, from an older nomad or hand
    // placement, is real and every node:fs call nomad makes addresses it
    // directly: no syscall in this path aliases it to the dotless name. This
    // is the full set a code review once found leaking through a gate keyed
    // on the inherited cause rather than the spelling, not a representative
    // sample.
    //
    // stubPlatform, not a vi.spyOn getter: the helper installs a DATA
    // descriptor and this file already uses it, so mixing an accessor
    // descriptor onto the same property is a restore hazard.
    const realPlatform = process.platform;
    try {
      stubPlatform('win32');
      const dotted = [
        'commands.',
        'rules.',
        'CLAUDE.md.',
        'my-statusline.cjs.',
        'agents.',
        'hooks.',
        'skills.',
        'projects.',
        'hosts.',
        'extras.',
        'path-map.json.',
        'settings.base.json.',
        'todos.',
        'settings.local.json.',
        '.credentials.json.',
        'plans.',
        'sessions.',
        '.env.',
        'id_rsa.',
        'credentials.',
        'server.pem.',
        'nul.',
        'con.',
        'com1.',
        'mytools.',
        '...',
      ];
      const names = ejectNames({ projects: {}, sharedDirs: dotted });
      expect(names).toEqual(expect.arrayContaining(dotted));
    } finally {
      stubPlatform(realPlatform);
    }
  });

  it('enumerates every trailing-dot spelling on this platform, whatever cause it inherited', () => {
    // Ordinary distinct directory names that alias nothing, so the inherited
    // cause describes a name this process never resolves them to, and
    // stranding one loses data.
    const names = ejectNames({
      projects: {},
      sharedDirs: ['mytools.', 'commands.', '.env.', 'settings.local.json.'],
    });
    expect(names).toEqual(
      expect.arrayContaining(['mytools.', 'commands.', '.env.', 'settings.local.json.']),
    );
  });

  it('does not print the reconciliation line for the SHARED_LINKS statics', () => {
    // Every static is in RESERVED_SHARED, so it fails the guard on its own
    // name. Gating on the guard alone would print this four times on every
    // host, for names that were never re-adopted.
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(join(repoHome, 'path-map.json'), JSON.stringify({ projects: {} }));
    for (const name of ['CLAUDE.md', 'commands', 'rules', 'my-statusline.cjs']) {
      const target = join(repoHome, 'shared', name);
      mkdirSync(target, { recursive: true });
      symlinkSync(target, join(claudeHome, name));
    }

    cmdEject({}, { claudeHome, repoHome });

    expect(allLogs(logSpy)).not.toContain('processing rejected entry already present');
  });

  it('a traversal-shaped sharedDirs entry is never enumerated, so nothing outside claudeHome is touched', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(
      join(repoHome, 'path-map.json'),
      JSON.stringify({ projects: {}, sharedDirs: ['../escape'] }),
    );
    // join(claudeHome, '../escape') resolves to a sibling of claudeHome. Point
    // a symlink there so an enumerated name would be materialized in place.
    const target = join(repoHome, 'shared', 'escape');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'outside.txt'), 'outside');
    const escapePath = join(claudeHome, '..', 'escape');
    symlinkSync(target, escapePath);

    cmdEject({}, { claudeHome, repoHome });

    // Untouched: still a symlink, and never named in the output.
    expect(lstatSync(escapePath).isSymbolicLink()).toBe(true);
    expect(allLogs(logSpy)).not.toContain('escape');
  });
});

describe('cmdEject win32 copy-sync modality', () => {
  let logSpy: MockInstance<(msg: string) => void>;
  const realPlatform = process.platform;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation((_msg: string) => undefined);
  });

  afterEach(() => {
    stubPlatform(realPlatform);
    vi.restoreAllMocks();
  });

  it('live: a real-copy SHARED_LINKS name is reported as "already a real copy" on win32', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(join(claudeHome, 'CLAUDE.md'), 'already real (win32 copy)');

    stubPlatform('win32');
    cmdEject({}, { claudeHome, repoHome });

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('already a real copy (win32 copy-sync): CLAUDE.md'),
    );
    expect(logSpy.mock.calls.some((c) => c[0].includes('skipped (not a symlink): CLAUDE.md'))).toBe(
      false,
    );
    // Unchanged, no mutation of the real file.
    expect(readFileSync(join(claudeHome, 'CLAUDE.md'), 'utf8')).toBe('already real (win32 copy)');
  });

  it('dry-run: a real-copy SHARED_LINKS name is reported as "already a real copy" on win32', () => {
    const { claudeHome, repoHome } = makeTempRoots();
    writeFileSync(join(claudeHome, 'CLAUDE.md'), 'already real (win32 copy)');

    stubPlatform('win32');
    cmdEject({ dryRun: true }, { claudeHome, repoHome });

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('already a real copy (win32 copy-sync): CLAUDE.md'),
    );
    expect(logSpy.mock.calls.some((c) => c[0].includes('skipped (not a symlink): CLAUDE.md'))).toBe(
      false,
    );
  });

  it.skipIf(isWin)(
    'non-win32: the same real-copy fixture still reports the posix "not a symlink" wording',
    () => {
      const { claudeHome, repoHome } = makeTempRoots();
      writeFileSync(join(claudeHome, 'CLAUDE.md'), 'already real');

      // realPlatform is whatever this dev/CI host actually is (posix here); no
      // setPlatform call, proving the win32 wording above is genuinely gated.
      cmdEject({}, { claudeHome, repoHome });

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('skipped (not a symlink): CLAUDE.md'),
      );
    },
  );
});
