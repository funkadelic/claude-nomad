import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

/** `vi.spyOn(console, 'log')` return type for log spy. */
type LogSpy = MockInstance<(...args: unknown[]) => void>;

/**
 * Sandbox for sync/extras/core.ts unit tests. Provides a fresh temp HOME with a
 * minimal `claude-nomad/` repo skeleton (path-map.json + shared/extras/) so
 * `loadValidatedExtras` and `eachExtrasTarget` can be tested in isolation.
 * Uses vi.resetModules() so each test loads a fresh module instance.
 */
function makeCoreEnv(): {
  testHome: string;
  repo: string;
  mapPath: string;
  sharedExtras: string;
  projectRoot: string;
  logSpy: LogSpy;
  cleanup: () => void;
} {
  const originalHome = process.env.HOME;
  const originalNomadHost = process.env.NOMAD_HOST;
  const testHome = mkdtempSync(join(tmpdir(), 'nomad-extras-core-'));
  process.env.HOME = testHome;
  process.env.NOMAD_HOST = 'test-host';
  const repo = join(testHome, 'claude-nomad');
  const mapPath = join(repo, 'path-map.json');
  const sharedExtras = join(repo, 'shared', 'extras');
  const projectRoot = join(testHome, 'fake-project');
  mkdirSync(sharedExtras, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  vi.resetModules();
  const logSpy: LogSpy = vi.spyOn(console, 'log').mockImplementation((..._args: unknown[]) => {
    /* captured */
  });
  return {
    testHome,
    repo,
    mapPath,
    sharedExtras,
    projectRoot,
    logSpy,
    cleanup: () => {
      vi.restoreAllMocks();
      if (originalHome !== undefined) process.env.HOME = originalHome;
      else delete process.env.HOME;
      if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
      else delete process.env.NOMAD_HOST;
      rmSync(testHome, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// loadValidatedExtras: early-exit conditions (L36/L37/L43 survivors)
// ---------------------------------------------------------------------------

describe('loadValidatedExtras early-exit guards (L36/L37/L43)', () => {
  let env: ReturnType<typeof makeCoreEnv>;

  beforeEach(() => {
    env = makeCoreEnv();
  });

  afterEach(() => {
    env.cleanup();
  });

  it('returns null when path-map.json is absent (kills L36 ConditionalExpression false)', async () => {
    // L36 `!existsSync(mapPath)` forced to `false` would proceed past the
    // missing-map guard and crash on `readPathMap`. With no map, must return null.
    const { loadValidatedExtras } = await import('./core.ts');
    expect(loadValidatedExtras({})).toBeNull();
  });

  it('returns null AND logs missingMsg when map absent with a message option (kills L37 ConditionalExpression)', async () => {
    // L37 `if (opts.missingMsg !== undefined) log(opts.missingMsg)` mutations:
    // - forced true: always logs (even when msg is undefined -> logs undefined)
    // - forced false: never logs (skips the message on early exit)
    // - === undefined: inverts the guard (logs when undefined, skips when defined)
    const { loadValidatedExtras } = await import('./core.ts');
    const result = loadValidatedExtras({ missingMsg: 'path-map not found' });
    expect(result).toBeNull();
    const logged = env.logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(logged).toContain('path-map not found');
  });

  it('does NOT log when missingMsg is undefined (kills L37 EqualityOperator === undefined)', async () => {
    // If the guard were inverted to `=== undefined`, it would always log even
    // when missingMsg is not provided. Verify no log fires on undefined msg.
    const { loadValidatedExtras } = await import('./core.ts');
    loadValidatedExtras({ missingMsg: undefined });
    expect(env.logSpy.mock.calls as unknown[]).toHaveLength(0);
  });

  it('returns null when requireRepoExtras is true and shared/extras/ is absent (kills L36 BooleanLiteral/LogicalOperator)', async () => {
    // L36: `opts.requireRepoExtras === true && !existsSync(repoExtras)` sub-condition.
    // LogicalOperator mutation changes || to && (requires BOTH conditions for early exit).
    // BooleanLiteral forces requireRepoExtras check to false (never triggers for repoExtras absent).
    // Write a valid map with extras, but remove shared/extras/ so the guard fires.
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': env.projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    rmSync(env.sharedExtras, { recursive: true, force: true });
    const { loadValidatedExtras } = await import('./core.ts');
    // With requireRepoExtras=true and shared/extras/ absent, must return null.
    expect(loadValidatedExtras({ requireRepoExtras: true })).toBeNull();
    // Without requireRepoExtras=true, the repoExtras check is skipped; must proceed.
    vi.resetModules();
    const { loadValidatedExtras: load2 } = await import('./core.ts');
    // Re-create the map (module reload re-reads HOME from env).
    expect(load2({ requireRepoExtras: false })).not.toBeNull();
  });

  it('returns null when extras block is empty (kills L43 ConditionalExpression false)', async () => {
    // L43 `if (Object.keys(extrasMap).length === 0) return null` forced to `false`
    // would proceed past the empty-extras guard into the validation loop with no
    // entries, returning `{ map, extrasMap: {} }` instead of null.
    writeFileSync(
      env.mapPath,
      JSON.stringify({ projects: { foo: { 'test-host': env.projectRoot } } }) + '\n',
    );
    // No `extras` key -> extrasMap = {} -> length === 0.
    const { loadValidatedExtras } = await import('./core.ts');
    expect(loadValidatedExtras({})).toBeNull();
  });

  it('returns non-null when map has a valid extras entry (L36 false-guard baseline)', async () => {
    // Baseline: when all guards pass, loadValidatedExtras returns the parsed data.
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': env.projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras } = await import('./core.ts');
    const result = loadValidatedExtras({});
    expect(result).not.toBeNull();
    expect(result?.extrasMap).toEqual({ foo: ['.planning'] });
  });

  it('runs the validation loop over all logicals (kills L45 BlockStatement)', async () => {
    // L45 empties the for-loop body, skipping assertSafeLogical and assertSafeLocalRoot.
    // A traversal-unsafe logical key must cause a throw when the loop body runs.
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { '../etc': { 'test-host': env.projectRoot } },
        extras: { '../etc': ['.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras } = await import('./core.ts');
    // assertSafeLogical must fire on '../etc' and die.
    expect(() => loadValidatedExtras({})).toThrow();
  });

  it('absent logical does not crash due to optional chaining (kills L47 OptionalChaining and L48 ConditionalExpression)', async () => {
    // L47 removing `?.` would throw when projects[logical] is undefined.
    // L48 forcing `false` would skip the `assertSafeLocalRoot` call for a valid non-TBD root.
    // Test 1: logical not in projects at all (undefined access -> must not throw due to ?.)
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: {},
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras } = await import('./core.ts');
    // logical 'foo' not in projects -> map.projects['foo'] is undefined, [HOST] would crash without ?.
    // Single direct call: a throw here fails the test, covering the no-throw pin.
    const result = loadValidatedExtras({});
    // extrasMap is non-empty so result is non-null (validation loop ran without crashing).
    expect(result).not.toBeNull();
  });

  it('non-TBD local root triggers assertSafeLocalRoot (kills L48 ConditionalExpression false)', async () => {
    // L48 `if (localRoot && localRoot !== 'TBD')` forced to `false` skips the
    // assertSafeLocalRoot call; a non-absolute path must be rejected by
    // assertSafeLocalRoot when the guard is active.
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': 'relative/path' } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras } = await import('./core.ts');
    // assertSafeLocalRoot must reject a relative (non-absolute) path.
    expect(() => loadValidatedExtras({})).toThrow();
  });
});

// ---------------------------------------------------------------------------
// eachExtrasTarget: TBD / unmapped / whitelist filters (L72/L73/L78 survivors)
// ---------------------------------------------------------------------------

describe('eachExtrasTarget filters (L72/L73/L78)', () => {
  let env: ReturnType<typeof makeCoreEnv>;

  beforeEach(() => {
    env = makeCoreEnv();
  });

  afterEach(() => {
    env.cleanup();
  });

  it('skips projects with TBD local root and increments unmapped count (kills L72/L73)', async () => {
    // L72: removing `?.` on `v.map.projects[logical]?.[HOST]` would throw when
    //   the logical is not in projects.
    // L73: `if (!localRoot || localRoot === 'TBD')` forced to `false` would not
    //   skip TBD-mapped projects; they'd be yielded with 'TBD' as localRoot,
    //   causing a path-join crash downstream.
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': 'TBD' } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras, eachExtrasTarget } = await import('./core.ts');
    const v = loadValidatedExtras({});
    expect(v).not.toBeNull();
    const counts = { unmapped: 0, skipped: 0 };
    const targets = [...eachExtrasTarget(v!, counts)];
    // TBD root: no targets yielded, unmapped incremented.
    expect(targets).toHaveLength(0);
    expect(counts.unmapped).toBe(1);
    expect(counts.skipped).toBe(0);
  });

  it('skips projects with no host entry (undefined local root) and increments unmapped (kills L72 OptionalChaining)', async () => {
    // L72 removing `?.` would crash when map.projects[logical] is defined but
    // the HOST key is absent. Verify it yields nothing and increments unmapped.
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'other-host': '/tmp/foo' } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras, eachExtrasTarget } = await import('./core.ts');
    const v = loadValidatedExtras({});
    expect(v).not.toBeNull();
    const counts = { unmapped: 0, skipped: 0 };
    const targets = [...eachExtrasTarget(v!, counts)];
    expect(targets).toHaveLength(0);
    expect(counts.unmapped).toBe(1);
  });

  it('skips non-whitelisted dirnames and increments skipped count (kills L78 ConditionalExpression false)', async () => {
    // L78 `if (!whitelist.includes(dirname))` forced to `false` would yield
    // every dirname including non-whitelisted ones like 'node_modules'.
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': env.projectRoot } },
        extras: { foo: ['node_modules', '.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras, eachExtrasTarget } = await import('./core.ts');
    const v = loadValidatedExtras({});
    expect(v).not.toBeNull();
    const counts = { unmapped: 0, skipped: 0 };
    const targets = [...eachExtrasTarget(v!, counts)];
    // node_modules is not whitelisted; .planning is. Only .planning yielded.
    expect(targets).toHaveLength(1);
    expect(targets[0].dirname).toBe('.planning');
    expect(counts.skipped).toBe(1);
    expect(counts.unmapped).toBe(0);
  });

  it('yields all whitelisted dirnames for a mapped project (baseline for L78)', async () => {
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': env.projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const { loadValidatedExtras, eachExtrasTarget } = await import('./core.ts');
    const v = loadValidatedExtras({});
    expect(v).not.toBeNull();
    const counts = { unmapped: 0, skipped: 0 };
    const targets = [...eachExtrasTarget(v!, counts)];
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      logical: 'foo',
      localRoot: env.projectRoot,
      dirname: '.planning',
    });
    expect(counts.unmapped).toBe(0);
    expect(counts.skipped).toBe(0);
  });

  it('yields a target whose dirname is .claude when extras lists [.claude] (whitelist acceptance)', async () => {
    writeFileSync(
      env.mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': env.projectRoot } },
        extras: { foo: ['.claude'] },
      }) + '\n',
    );
    const { loadValidatedExtras, eachExtrasTarget } = await import('./core.ts');
    const v = loadValidatedExtras({});
    expect(v).not.toBeNull();
    const counts = { unmapped: 0, skipped: 0 };
    const targets = [...eachExtrasTarget(v!, counts)];
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      logical: 'foo',
      localRoot: env.projectRoot,
      dirname: '.claude',
    });
    expect(counts.skipped).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// copyExtrasFiltered: ALWAYS_NEVER_SYNC filter semantics
// ---------------------------------------------------------------------------

describe('copyExtrasFiltered ALWAYS_NEVER_SYNC filter', () => {
  let tmpSrc: string;
  let tmpDst: string;

  beforeEach(() => {
    tmpSrc = mkdtempSync(join(tmpdir(), 'nomad-core-filter-src-'));
    tmpDst = mkdtempSync(join(tmpdir(), 'nomad-core-filter-dst-'));
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpSrc, { recursive: true, force: true });
    rmSync(tmpDst, { recursive: true, force: true });
  });

  it('excludes settings.local.json and copies settings.json and hooks/foo.cjs', async () => {
    // Build a src tree mirroring a real .claude/ directory.
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"claude-opus-4-5"}\n');
    writeFileSync(join(tmpSrc, 'settings.local.json'), 'secret=1\n');
    mkdirSync(join(tmpSrc, 'hooks'), { recursive: true });
    writeFileSync(join(tmpSrc, 'hooks', 'foo.cjs'), '// hook\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.planning'));

    // Blocked: ALWAYS_NEVER_SYNC entry must not appear in dst.
    expect(existsSync(join(tmpDst, 'settings.local.json'))).toBe(false);
    // Allowed: non-blocked entries must be present.
    expect(existsSync(join(tmpDst, 'settings.json'))).toBe(true);
    expect(existsSync(join(tmpDst, 'hooks', 'foo.cjs'))).toBe(true);
  });

  it('strips credential-pattern files and a case-folded denied name from the copy', async () => {
    // gitleaks is otherwise the only content backstop for opt-in extras, so the
    // name-based filter must also block credential filetypes the exact set does
    // not enumerate (.env, *.pem), and a case-folded denied name (a macOS
    // case-fold of settings.local.json) that Set.has would miss.
    writeFileSync(join(tmpSrc, '.env'), 'TOKEN=secret\n');
    writeFileSync(join(tmpSrc, 'deploy.pem'), '-----BEGIN KEY-----\n');
    writeFileSync(join(tmpSrc, 'Settings.Local.JSON'), 'host=1\n');
    writeFileSync(join(tmpSrc, 'keep.md'), '# notes\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.planning'));

    expect(existsSync(join(tmpDst, '.env'))).toBe(false);
    expect(existsSync(join(tmpDst, 'deploy.pem'))).toBe(false);
    expect(existsSync(join(tmpDst, 'Settings.Local.JSON'))).toBe(false);
    expect(existsSync(join(tmpDst, 'keep.md'))).toBe(true);
  });

  // Trailing dots and spaces are a trivially-cheap evasion of the
  // `$`-anchored SECRET_FILE_PATTERNS: skip on win32, where whether NTFS
  // accepts such a basename through node:fs is unverified on this project's
  // CI, and the platform-independent proof already lives in the
  // predicate-level tests in config.test.ts.
  it.skipIf(process.platform === 'win32')(
    'strips a trailing-dot credential name from the copy',
    async () => {
      writeFileSync(join(tmpSrc, '.env.'), 'TOKEN=secret\n');
      writeFileSync(join(tmpSrc, 'id_rsa.'), '-----BEGIN KEY-----\n');
      writeFileSync(join(tmpSrc, 'keep.md'), '# notes\n');

      const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
      copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.planning'));

      expect(existsSync(join(tmpDst, '.env.'))).toBe(false);
      expect(existsSync(join(tmpDst, 'id_rsa.'))).toBe(false);
      expect(existsSync(join(tmpDst, 'keep.md'))).toBe(true);
    },
  );

  // The exact-name axis of isDeniedName (blockSet.has(stripped)) is what
  // protects a trailing-dot spelling of an EXACT denylist entry like
  // `settings.local.json`, distinct from the pattern axis exercised above.
  // Nested at depth (not the source root) so the "blocked at any depth"
  // claim covers this axis too, not only the credential-pattern one.
  it.skipIf(process.platform === 'win32')(
    'strips a nested trailing-dot spelling of an exact denylist entry from the copy',
    async () => {
      mkdirSync(join(tmpSrc, 'sub'), { recursive: true });
      writeFileSync(join(tmpSrc, 'sub', 'settings.local.json.'), 'host=1\n');
      writeFileSync(join(tmpSrc, 'sub', 'keep.json'), '{"ok":1}\n');

      const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
      copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.planning'));

      expect(existsSync(join(tmpDst, 'sub', 'settings.local.json.'))).toBe(false);
      expect(existsSync(join(tmpDst, 'sub', 'keep.json'))).toBe(true);
    },
  );

  it('allows a todos/ dir under the .planning denylist (NEVER_SYNC-but-not-ALWAYS_NEVER_SYNC)', async () => {
    // todos/ is in NEVER_SYNC but NOT in ALWAYS_NEVER_SYNC; under the .planning
    // (ALWAYS_NEVER_SYNC) denylist it must pass.
    mkdirSync(join(tmpSrc, 'todos'), { recursive: true });
    writeFileSync(join(tmpSrc, 'todos', 'task.md'), '# task\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.planning'));

    expect(existsSync(join(tmpDst, 'todos', 'task.md'))).toBe(true);
  });

  it('allows a plans/ dir under the .planning denylist (another NEVER_SYNC-but-not-ALWAYS name)', async () => {
    mkdirSync(join(tmpSrc, 'plans'), { recursive: true });
    writeFileSync(join(tmpSrc, 'plans', 'roadmap.md'), '# roadmap\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.planning'));

    expect(existsSync(join(tmpDst, 'plans', 'roadmap.md'))).toBe(true);
  });

  it('strips NEVER_SYNC-only names under the .claude denylist while keeping config', async () => {
    // The .claude extra uses the full NEVER_SYNC boundary: ephemeral host-local
    // names (todos/, shell-snapshots/, sessions/) must be stripped, while config
    // (settings.json, hooks/) survives.
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"claude-opus-4-5"}\n');
    mkdirSync(join(tmpSrc, 'hooks'), { recursive: true });
    writeFileSync(join(tmpSrc, 'hooks', 'foo.cjs'), '// hook\n');
    mkdirSync(join(tmpSrc, 'todos'), { recursive: true });
    writeFileSync(join(tmpSrc, 'todos', 'task.md'), '# task\n');
    mkdirSync(join(tmpSrc, 'shell-snapshots'), { recursive: true });
    writeFileSync(join(tmpSrc, 'shell-snapshots', 'snap.sh'), 'export X=1\n');
    mkdirSync(join(tmpSrc, 'sessions'), { recursive: true });
    writeFileSync(join(tmpSrc, 'sessions', 's.json'), '{}\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.claude'));

    // Stripped: NEVER_SYNC names that the narrow ALWAYS_NEVER_SYNC subset misses.
    expect(existsSync(join(tmpDst, 'todos'))).toBe(false);
    expect(existsSync(join(tmpDst, 'shell-snapshots'))).toBe(false);
    expect(existsSync(join(tmpDst, 'sessions'))).toBe(false);
    // Kept: config content.
    expect(existsSync(join(tmpDst, 'settings.json'))).toBe(true);
    expect(existsSync(join(tmpDst, 'hooks', 'foo.cjs'))).toBe(true);
  });

  it('filters a denied basename nested below the top level (depth, not just root)', async () => {
    // The security claim is "blocked at any depth"; prove the basename filter
    // fires on a nested entry, not only at the source root.
    mkdirSync(join(tmpSrc, 'sub'), { recursive: true });
    writeFileSync(join(tmpSrc, 'sub', 'settings.local.json'), 'secret=1\n');
    writeFileSync(join(tmpSrc, 'sub', 'keep.json'), '{"ok":1}\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'sub', 'settings.local.json'))).toBe(false);
    expect(existsSync(join(tmpDst, 'sub', 'keep.json'))).toBe(true);
  });

  it('keeps the root src entry even when its basename is a denied name', async () => {
    // The denylist applies to contents, not the source dir. A src dir whose own
    // basename collides with a denied name (e.g. todos/) must still be mirrored,
    // not silently produce an empty dst.
    const deniedRoot = join(tmpSrc, 'todos');
    mkdirSync(deniedRoot, { recursive: true });
    writeFileSync(join(deniedRoot, 'inner.md'), '# inner\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(deniedRoot, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'inner.md'))).toBe(true);
  });

  it('extrasDenySet returns CLAUDE_EXTRA_NEVER_SYNC for .claude and ALWAYS_NEVER_SYNC for others', async () => {
    const { extrasDenySet } = await import('./core.ts');
    const { CLAUDE_EXTRA_NEVER_SYNC, ALWAYS_NEVER_SYNC } = await import('../../core/config.ts');
    expect(extrasDenySet('.claude')).toBe(CLAUDE_EXTRA_NEVER_SYNC);
    expect(extrasDenySet('.planning')).toBe(ALWAYS_NEVER_SYNC);
    expect(extrasDenySet('CLAUDE.md')).toBe(ALWAYS_NEVER_SYNC);
  });

  it('strips a projects/ dir under the .claude denylist (session transcripts, not in base NEVER_SYNC)', async () => {
    // `projects` is absent from NEVER_SYNC (mapped projects sync transcripts via
    // the path-remap mechanism), but the .claude extra must still strip a raw
    // projects/ dir so transcripts never ride through the extras gate.
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"claude-opus-4-5"}\n');
    mkdirSync(join(tmpSrc, 'projects', 'enc'), { recursive: true });
    writeFileSync(join(tmpSrc, 'projects', 'enc', 'transcript.jsonl'), '{"secret":1}\n');

    const { copyExtrasFiltered, extrasDenySet } = await import('./core.ts');
    copyExtrasFiltered(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'projects'))).toBe(false);
    expect(existsSync(join(tmpDst, 'settings.json'))).toBe(true);
  });

  it('unfiltered copyExtras still copies settings.local.json (original behavior unchanged)', async () => {
    writeFileSync(join(tmpSrc, 'settings.local.json'), 'secret=1\n');
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"claude-sonnet-4-6"}\n');

    const { copyExtras } = await import('./core.ts');
    copyExtras(tmpSrc, tmpDst);

    // copyExtras is unfiltered; the blocked file must still appear in dst.
    expect(existsSync(join(tmpDst, 'settings.local.json'))).toBe(true);
    expect(existsSync(join(tmpDst, 'settings.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// copyExtrasFilteredPreserving: pull-only preserving copy semantics
// ---------------------------------------------------------------------------

describe('copyExtrasFilteredPreserving pull-only preserving copy', () => {
  let tmpSrc: string;
  let tmpDst: string;
  // An out-of-tree dir created by the symlink-root test; cleaned unconditionally
  // in afterEach so a failed assertion cannot leak it.
  let tmpExternal: string | undefined;

  beforeEach(() => {
    tmpSrc = mkdtempSync(join(tmpdir(), 'nomad-core-pres-src-'));
    tmpDst = mkdtempSync(join(tmpdir(), 'nomad-core-pres-dst-'));
    tmpExternal = undefined;
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpSrc, { recursive: true, force: true });
    rmSync(tmpDst, { recursive: true, force: true });
    if (tmpExternal !== undefined) rmSync(tmpExternal, { recursive: true, force: true });
  });

  it('Test A (regression): preserves a deny-set dst file absent from src', async () => {
    // The core bug: settings.local.json lives on the host dst but is absent from
    // the repo src (push filtered it out). After a pull it must still exist.
    writeFileSync(join(tmpDst, 'settings.local.json'), 'host-local=1\n');
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"claude-opus-4-5"}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'settings.local.json'))).toBe(true);
    expect(readFileSync(join(tmpDst, 'settings.local.json'), 'utf8')).toBe('host-local=1\n');
  });

  it('Test B (true-mirror deletion): removes a non-deny dst file absent from src', async () => {
    // A synced file that was removed from the repo must be pruned from dst.
    writeFileSync(join(tmpDst, 'stale.json'), 'old=1\n');
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"claude-opus-4-5"}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'stale.json'))).toBe(false);
    expect(existsSync(join(tmpDst, 'settings.json'))).toBe(true);
  });

  it('Test C (overwrite synced file): overwrites a non-deny file present in both src and dst', async () => {
    writeFileSync(join(tmpDst, 'settings.json'), '{"model":"old"}\n');
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"new"}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(readFileSync(join(tmpDst, 'settings.json'), 'utf8')).toBe('{"model":"new"}\n');
  });

  it('Test D (filter applies to src): a deny-set file in src is NOT copied to dst', async () => {
    // Even if the repo were poisoned and contained settings.local.json, the
    // filter must strip it from the copy (defense-in-depth).
    writeFileSync(join(tmpSrc, 'settings.local.json'), 'secret=1\n');
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"x"}\n');
    // dst does NOT have settings.local.json pre-existing.
    rmSync(join(tmpDst, 'settings.local.json'), { force: true });

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'settings.local.json'))).toBe(false);
    expect(existsSync(join(tmpDst, 'settings.json'))).toBe(true);
  });

  it('Test E (fresh pull): dst does not exist before the call; function copies filtered src content', async () => {
    rmSync(tmpDst, { recursive: true, force: true });
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"fresh"}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    expect(() =>
      copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude')),
    ).not.toThrow();

    expect(existsSync(join(tmpDst, 'settings.json'))).toBe(true);
    expect(readFileSync(join(tmpDst, 'settings.json'), 'utf8')).toBe('{"model":"fresh"}\n');
  });

  it('Test F (root src entry kept): src whose own basename is denied is still mirrored', async () => {
    // The srcEntry === src predicate branch: the root src is always kept even
    // when its basename collides with a blocked name.
    const deniedRoot = join(tmpSrc, 'todos');
    mkdirSync(deniedRoot, { recursive: true });
    writeFileSync(join(deniedRoot, 'inner.md'), '# inner\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(deniedRoot, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'inner.md'))).toBe(true);
  });

  it('Test G (non-deny file present in both): overwritten by copy, not removed in prune pass', async () => {
    // The prune pass skips a dst entry that also exists in src (the
    // existsSync(join(src, name)) branch). It stays and is then overwritten.
    writeFileSync(join(tmpDst, 'settings.json'), '{"model":"old"}\n');
    writeFileSync(join(tmpSrc, 'settings.json'), '{"model":"updated"}\n');
    // Also add a host-local deny-set file to cover the blockSet.has branch.
    writeFileSync(join(tmpDst, 'settings.local.json'), 'local=1\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    // Non-deny file in both: overwritten with src content.
    expect(readFileSync(join(tmpDst, 'settings.json'), 'utf8')).toBe('{"model":"updated"}\n');
    // Deny-set file: preserved unchanged.
    expect(readFileSync(join(tmpDst, 'settings.local.json'), 'utf8')).toBe('local=1\n');
  });

  it('recursive prune: a nested non-deny file absent from src is removed', async () => {
    // The prune mirrors at depth, not just the top level: a synced file removed
    // from the repo under a shared subdir must be pruned from dst.
    mkdirSync(join(tmpDst, 'hooks'), { recursive: true });
    writeFileSync(join(tmpDst, 'hooks', 'stale.cjs'), 'old\n');
    mkdirSync(join(tmpSrc, 'hooks'), { recursive: true });
    writeFileSync(join(tmpSrc, 'hooks', 'new.cjs'), 'new\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(existsSync(join(tmpDst, 'hooks', 'stale.cjs'))).toBe(false);
    expect(existsSync(join(tmpDst, 'hooks', 'new.cjs'))).toBe(true);
  });

  it('type change: a dst directory is replaced by a same-named src file', async () => {
    // dst has a non-empty dir, src has a regular file at the same name. The prune
    // removes the dst dir on the type mismatch so cpSync can write the file
    // (cpSync cannot overwrite a non-empty dir with a file).
    mkdirSync(join(tmpDst, 'foo'), { recursive: true });
    writeFileSync(join(tmpDst, 'foo', 'inner.txt'), 'x\n');
    writeFileSync(join(tmpSrc, 'foo'), 'file-content\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    expect(() =>
      copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude')),
    ).not.toThrow();

    expect(statSync(join(tmpDst, 'foo')).isFile()).toBe(true);
    expect(readFileSync(join(tmpDst, 'foo'), 'utf8')).toBe('file-content\n');
  });

  it('type change, reverse: a dst file is replaced by a same-named src directory', async () => {
    // Mirror of the above: dst is a file, src is a directory at the same name.
    writeFileSync(join(tmpDst, 'bar'), 'old-file\n');
    mkdirSync(join(tmpSrc, 'bar'), { recursive: true });
    writeFileSync(join(tmpSrc, 'bar', 'inner.txt'), 'inner\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    expect(() =>
      copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude')),
    ).not.toThrow();

    expect(statSync(join(tmpDst, 'bar')).isDirectory()).toBe(true);
    expect(existsSync(join(tmpDst, 'bar', 'inner.txt'))).toBe(true);
  });

  it('Test IN-01 (nested deny-set): preserves a deny-set file nested under a shared subdir', async () => {
    // The exact data-loss class the fix targets, at depth: a host-local
    // settings.local.json under a shared subdir must survive the pull.
    mkdirSync(join(tmpDst, 'sub'), { recursive: true });
    writeFileSync(join(tmpDst, 'sub', 'settings.local.json'), 'host=1\n');
    mkdirSync(join(tmpSrc, 'sub'), { recursive: true });
    writeFileSync(join(tmpSrc, 'sub', 'keep.json'), '{"a":1}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    expect(readFileSync(join(tmpDst, 'sub', 'settings.local.json'), 'utf8')).toBe('host=1\n');
    expect(existsSync(join(tmpDst, 'sub', 'keep.json'))).toBe(true);
  });

  it('Test root guard (file): a dst that is a regular file is replaced by the mirrored src dir', async () => {
    // A non-directory root must be removed wholesale so cpSync recreates it,
    // rather than readdirSync throwing ENOTDIR on the file.
    const dstFile = join(tmpDst, 'asfile');
    writeFileSync(dstFile, 'i am a file\n');
    writeFileSync(join(tmpSrc, 'settings.json'), '{"a":1}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    expect(() =>
      copyExtrasFilteredPreserving(tmpSrc, dstFile, extrasDenySet('.claude')),
    ).not.toThrow();

    expect(statSync(dstFile).isDirectory()).toBe(true);
    expect(existsSync(join(dstFile, 'settings.json'))).toBe(true);
  });

  it('Test root guard (symlink): does not delete through a dst symlink to an external dir', async () => {
    // If dst is a symlink to a dir, the prune must NOT follow it and delete the
    // target's contents. The root is replaced by a real mirrored dir; the
    // external tree is left untouched.
    const external = mkdtempSync(join(tmpdir(), 'nomad-core-pres-ext-'));
    tmpExternal = external; // afterEach removes it even if an assertion below fails
    writeFileSync(join(external, 'keep.txt'), 'precious\n');
    const dstLink = join(tmpDst, 'link');
    symlinkSync(external, dstLink);
    writeFileSync(join(tmpSrc, 'settings.json'), '{"a":1}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, dstLink, extrasDenySet('.claude'));

    // External content survives (no readdir-follow delete).
    expect(existsSync(join(external, 'keep.txt'))).toBe(true);
    // dst link replaced by a real dir holding the mirrored config.
    expect(statSync(dstLink).isDirectory()).toBe(true);
    expect(existsSync(join(dstLink, 'settings.json'))).toBe(true);
  });

  it('Test WR-symlink (write-through): does not write through a pre-existing dst symlink', async () => {
    // The arbitrary-file-write class: a poisoned repo plants a benignly-named
    // symlink (copied verbatim into dst on an earlier pull), then on a later
    // pull ships a regular file of the same name. Without the symlink strip,
    // cpSync(force) writes THROUGH the surviving dst link to its external
    // target. The strip must remove the link first so the external file is
    // untouched and dst holds a fresh regular file.
    const external = mkdtempSync(join(tmpdir(), 'nomad-core-pres-ext-'));
    tmpExternal = external;
    writeFileSync(join(external, 'target.txt'), 'precious\n');
    const nestedTarget = join(external, 'nested.txt');
    writeFileSync(nestedTarget, 'also-precious\n');

    // Top-level: dst has a symlink `innocent` -> external file; src ships a
    // regular file of the same name.
    symlinkSync(join(external, 'target.txt'), join(tmpDst, 'innocent'));
    writeFileSync(join(tmpSrc, 'innocent'), 'attacker\n');
    // Nested (recursion branch): both sides have a real `sub` dir; dst holds a
    // symlink inside it, src a regular file.
    mkdirSync(join(tmpDst, 'sub'), { recursive: true });
    symlinkSync(nestedTarget, join(tmpDst, 'sub', 'deep'));
    mkdirSync(join(tmpSrc, 'sub'), { recursive: true });
    writeFileSync(join(tmpSrc, 'sub', 'deep'), 'attacker-deep\n');
    // isExcluded-continue branch: a deny-set name present in src.
    writeFileSync(join(tmpSrc, 'settings.local.json'), 'x=1\n');
    // dstStat-undefined-continue branch: a src-only name absent from dst.
    writeFileSync(join(tmpSrc, 'fresh.json'), '{"a":1}\n');

    const { copyExtrasFilteredPreserving, extrasDenySet } = await import('./core.ts');
    copyExtrasFilteredPreserving(tmpSrc, tmpDst, extrasDenySet('.claude'));

    // External targets are NOT overwritten through the links.
    expect(readFileSync(join(external, 'target.txt'), 'utf8')).toBe('precious\n');
    expect(readFileSync(nestedTarget, 'utf8')).toBe('also-precious\n');
    // dst entries are fresh regular files with src content (not symlinks).
    expect(lstatSync(join(tmpDst, 'innocent')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(tmpDst, 'innocent'), 'utf8')).toBe('attacker\n');
    expect(lstatSync(join(tmpDst, 'sub', 'deep')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(tmpDst, 'sub', 'deep'), 'utf8')).toBe('attacker-deep\n');
  });
});

// ---------------------------------------------------------------------------
// copyExtrasOverlay: non-pruning overlay copy for .planning
// ---------------------------------------------------------------------------

describe('copyExtrasOverlay non-pruning overlay copy', () => {
  let tmpSrc: string;
  let tmpDst: string;

  beforeEach(() => {
    tmpSrc = mkdtempSync(join(tmpdir(), 'nomad-core-overlay-src-'));
    tmpDst = mkdtempSync(join(tmpdir(), 'nomad-core-overlay-dst-'));
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpSrc, { recursive: true, force: true });
    rmSync(tmpDst, { recursive: true, force: true });
  });

  it('copies the full src tree into an empty dst', async () => {
    // Overlay onto an empty dst must produce an identical copy of src.
    mkdirSync(join(tmpSrc, 'sub'), { recursive: true });
    writeFileSync(join(tmpSrc, 'a.md'), '# a\n');
    writeFileSync(join(tmpSrc, 'sub', 'b.md'), '# b\n');

    const { copyExtrasOverlay } = await import('./core.ts');
    copyExtrasOverlay(tmpSrc, tmpDst);

    expect(existsSync(join(tmpDst, 'a.md'))).toBe(true);
    expect(existsSync(join(tmpDst, 'sub', 'b.md'))).toBe(true);
    expect(readFileSync(join(tmpDst, 'a.md'), 'utf8')).toBe('# a\n');
  });

  it('leaves a dst-only file untouched after an overlay (non-mirror property)', async () => {
    // The defining property: a file that exists ONLY in dst must survive the
    // overlay. copyExtras would delete it (rmSync first); copyExtrasOverlay must not.
    writeFileSync(join(tmpDst, 'local-only.md'), 'local\n');
    writeFileSync(join(tmpSrc, 'synced.md'), 'synced\n');

    const { copyExtrasOverlay } = await import('./core.ts');
    copyExtrasOverlay(tmpSrc, tmpDst);

    // Dst-only file must survive.
    expect(existsSync(join(tmpDst, 'local-only.md'))).toBe(true);
    expect(readFileSync(join(tmpDst, 'local-only.md'), 'utf8')).toBe('local\n');
    // Src file must also be present.
    expect(existsSync(join(tmpDst, 'synced.md'))).toBe(true);
  });

  it('overwrites a dst file that also exists in src with the src content', async () => {
    // Overlay writes/overwrites src files; a file present in both gets the src version.
    writeFileSync(join(tmpDst, 'shared.md'), 'old\n');
    writeFileSync(join(tmpSrc, 'shared.md'), 'new\n');

    const { copyExtrasOverlay } = await import('./core.ts');
    copyExtrasOverlay(tmpSrc, tmpDst);

    expect(readFileSync(join(tmpDst, 'shared.md'), 'utf8')).toBe('new\n');
  });

  it('copies a relative symlink verbatim (verbatimSymlinks: true behavior)', async () => {
    // A relative symlink in src must appear in dst as a symlink with the same
    // target string, not as a dereferenced copy.
    writeFileSync(join(tmpSrc, 'target.md'), 'target\n');
    symlinkSync('target.md', join(tmpSrc, 'link.md'));

    const { copyExtrasOverlay } = await import('./core.ts');
    copyExtrasOverlay(tmpSrc, tmpDst);

    const dstStat = lstatSync(join(tmpDst, 'link.md'));
    expect(dstStat.isSymbolicLink()).toBe(true);
  });

  it('creates dst when it does not pre-exist (fresh pull scenario)', async () => {
    // copyExtrasOverlay must create dst via cpSync recursive with no
    // pre-existing-dst assumption.
    rmSync(tmpDst, { recursive: true, force: true });
    writeFileSync(join(tmpSrc, 'plan.md'), '# plan\n');

    const { copyExtrasOverlay } = await import('./core.ts');
    expect(() => copyExtrasOverlay(tmpSrc, tmpDst)).not.toThrow();

    expect(existsSync(join(tmpDst, 'plan.md'))).toBe(true);
  });
});

// copyExtrasOverlayFiltered: filtered overlay copy for .planning
// ---------------------------------------------------------------------------

describe('copyExtrasOverlayFiltered filtered overlay copy', () => {
  let tmpSrc: string;
  let tmpDst: string;

  beforeEach(() => {
    tmpSrc = mkdtempSync(join(tmpdir(), 'nomad-core-ovflt-src-'));
    tmpDst = mkdtempSync(join(tmpdir(), 'nomad-core-ovflt-dst-'));
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpSrc, { recursive: true, force: true });
    rmSync(tmpDst, { recursive: true, force: true });
  });

  it('copies allowed files and excludes blocked basenames', async () => {
    // Blocked basename must not appear in dst; allowed files must be copied.
    writeFileSync(join(tmpSrc, 'PLAN.md'), '# plan\n');
    writeFileSync(join(tmpSrc, '.credentials.json'), '{"secret":"drop"}\n');

    const { copyExtrasOverlayFiltered } = await import('./core.ts');
    copyExtrasOverlayFiltered(tmpSrc, tmpDst, new Set(['.credentials.json']));

    expect(existsSync(join(tmpDst, 'PLAN.md'))).toBe(true);
    expect(existsSync(join(tmpDst, '.credentials.json'))).toBe(false);
  });

  it('preserves dst-only files (overlay semantics: no rmSync before copy)', async () => {
    // A file in dst with no src counterpart must survive after the filtered overlay.
    writeFileSync(join(tmpDst, 'dst-only.md'), 'local only\n');
    writeFileSync(join(tmpSrc, 'PLAN.md'), '# plan\n');

    const { copyExtrasOverlayFiltered } = await import('./core.ts');
    copyExtrasOverlayFiltered(tmpSrc, tmpDst, new Set());

    expect(existsSync(join(tmpDst, 'dst-only.md'))).toBe(true);
    expect(existsSync(join(tmpDst, 'PLAN.md'))).toBe(true);
  });

  it('throws NomadFatal on an EINVAL type collision instead of a raw cpSync error', async () => {
    // Simulate a type collision: dst has a non-empty directory at 'foo' but src
    // has a file named 'foo'. cpSync throws EINVAL; the wrapper converts it to
    // NomadFatal so cmdPull surfaces an actionable message.
    writeFileSync(join(tmpSrc, 'foo'), 'file not dir\n');
    mkdirSync(join(tmpDst, 'foo'), { recursive: true });
    writeFileSync(join(tmpDst, 'foo', 'existing.md'), 'nested\n');

    const { copyExtrasOverlayFiltered } = await import('./core.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    expect(() => copyExtrasOverlayFiltered(tmpSrc, tmpDst, new Set())).toThrow(NomadFatal);
  });

  it.skipIf(process.platform === 'win32')(
    'replaces a symlinked destination root instead of copying through it',
    async () => {
      // stripCollidingDstSymlinks only walks CHILDREN, so without the root
      // guard cpSync follows a symlink AT dst and writes outside the tree. A
      // repo-controlled dst (shared/<name> on the pull-side mirror) makes that
      // an arbitrary-write primitive.
      const outside = mkdtempSync(join(tmpdir(), 'nomad-core-ovflt-outside-'));
      const linkedDst = join(tmpDst, 'linked');
      symlinkSync(outside, linkedDst);
      writeFileSync(join(tmpSrc, 'PLAN.md'), '# plan\n');

      const { copyExtrasOverlayFiltered } = await import('./core.ts');
      copyExtrasOverlayFiltered(tmpSrc, linkedDst, new Set());

      expect(lstatSync(linkedDst).isSymbolicLink(), 'dst root is still a symlink').toBe(false);
      expect(existsSync(join(linkedDst, 'PLAN.md'))).toBe(true);
      expect(existsSync(join(outside, 'PLAN.md')), 'copy escaped through the symlink').toBe(false);
      rmSync(outside, { recursive: true, force: true });
    },
  );

  it('replaces a plain-file destination root so the copy can recreate it as a directory', async () => {
    const fileDst = join(tmpDst, 'was-a-file');
    writeFileSync(fileDst, 'not a directory\n');
    writeFileSync(join(tmpSrc, 'PLAN.md'), '# plan\n');

    const { copyExtrasOverlayFiltered } = await import('./core.ts');
    copyExtrasOverlayFiltered(tmpSrc, fileDst, new Set());

    expect(lstatSync(fileDst).isDirectory()).toBe(true);
    expect(existsSync(join(fileDst, 'PLAN.md'))).toBe(true);
  });
});

// copyExtrasOverlaySkipDiverged: divergence-skip overlay copy for .planning pull
// ---------------------------------------------------------------------------

describe('copyExtrasOverlaySkipDiverged divergence-skip overlay copy', () => {
  let tmpSrc: string;
  let tmpDst: string;

  beforeEach(() => {
    tmpSrc = mkdtempSync(join(tmpdir(), 'nomad-core-skipdiv-src-'));
    tmpDst = mkdtempSync(join(tmpdir(), 'nomad-core-skipdiv-dst-'));
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpSrc, { recursive: true, force: true });
    rmSync(tmpDst, { recursive: true, force: true });
  });

  it('skips a diverged file (in divergedSet): dst keeps its local content', async () => {
    // The defining property: a file present on both sides whose relative path is
    // in divergedSet is NOT overwritten; the local bytes survive.
    writeFileSync(join(tmpDst, 'STATE.md'), 'local edit\n');
    writeFileSync(join(tmpSrc, 'STATE.md'), 'repo version\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(), new Set(['STATE.md']));

    expect(readFileSync(join(tmpDst, 'STATE.md'), 'utf8')).toBe('local edit\n');
  });

  it('overwrites a both-sides file that is NOT in divergedSet with the src content', async () => {
    writeFileSync(join(tmpDst, 'ROADMAP.md'), 'old\n');
    writeFileSync(join(tmpSrc, 'ROADMAP.md'), 'new\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(), new Set());

    expect(readFileSync(join(tmpDst, 'ROADMAP.md'), 'utf8')).toBe('new\n');
  });

  it('creates a repo-only file (overlay semantics) even while skipping a diverged sibling', async () => {
    // Skip must be per-file: a diverged file is kept, but a repo-only file is
    // still created, and a nested diverged path resolves relative to src.
    mkdirSync(join(tmpDst, 'sub'), { recursive: true });
    mkdirSync(join(tmpSrc, 'sub'), { recursive: true });
    writeFileSync(join(tmpDst, 'sub', 'Y.md'), 'local Y\n');
    writeFileSync(join(tmpSrc, 'sub', 'Y.md'), 'repo Y\n');
    writeFileSync(join(tmpSrc, 'NEW.md'), 'brand new\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(), new Set([join('sub', 'Y.md')]));

    expect(readFileSync(join(tmpDst, 'sub', 'Y.md'), 'utf8')).toBe('local Y\n');
    expect(existsSync(join(tmpDst, 'NEW.md'))).toBe(true);
    expect(readFileSync(join(tmpDst, 'NEW.md'), 'utf8')).toBe('brand new\n');
  });

  it('leaves a dst-only file untouched (overlay: no rmSync before copy)', async () => {
    writeFileSync(join(tmpDst, 'local-only.md'), 'local only\n');
    writeFileSync(join(tmpSrc, 'PLAN.md'), '# plan\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(), new Set());

    expect(existsSync(join(tmpDst, 'local-only.md'))).toBe(true);
    expect(existsSync(join(tmpDst, 'PLAN.md'))).toBe(true);
  });

  it('excludes a blocked basename from the copy (deny-set filter preserved)', async () => {
    writeFileSync(join(tmpSrc, 'PLAN.md'), '# plan\n');
    writeFileSync(join(tmpSrc, '.credentials.json'), '{"secret":"drop"}\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(['.credentials.json']), new Set());

    expect(existsSync(join(tmpDst, 'PLAN.md'))).toBe(true);
    expect(existsSync(join(tmpDst, '.credentials.json'))).toBe(false);
  });

  it('strips a colliding dst symlink before the overlay (no write-through)', async () => {
    // A benignly-named dst symlink must be removed before cpSync so a poisoned
    // repo cannot write THROUGH it to an external target.
    const external = mkdtempSync(join(tmpdir(), 'nomad-core-skipdiv-ext-'));
    writeFileSync(join(external, 'sink.md'), 'external\n');
    symlinkSync(external, join(tmpDst, 'evil'));
    mkdirSync(join(tmpSrc, 'evil'), { recursive: true });
    writeFileSync(join(tmpSrc, 'evil', 'note.md'), 'repo note\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(), new Set());

    // dst/evil is now a real directory holding the repo file, and the external
    // target was NOT written through.
    expect(lstatSync(join(tmpDst, 'evil')).isDirectory()).toBe(true);
    expect(existsSync(join(tmpDst, 'evil', 'note.md'))).toBe(true);
    expect(existsSync(join(external, 'note.md'))).toBe(false);
    rmSync(external, { recursive: true, force: true });
  });

  it('replaces a local file with a repo folder of that name', async () => {
    writeFileSync(join(tmpDst, 'notes'), 'a file\n');
    mkdirSync(join(tmpSrc, 'notes'));
    writeFileSync(join(tmpSrc, 'notes', 'new.md'), 'new\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(), new Set());

    expect(readFileSync(join(tmpDst, 'notes', 'new.md'), 'utf8')).toBe('new\n');
  });

  it('crafted repo file cannot bypass the guard: divergedSet skip is not overridable', async () => {
    // Even if the repo file is crafted to differ, its presence in
    // divergedSet forces a skip; the local file is preserved.
    writeFileSync(join(tmpDst, 'STATE.md'), 'trusted local\n');
    writeFileSync(join(tmpSrc, 'STATE.md'), 'attacker-controlled repo bytes\n');

    const { copyExtrasOverlaySkipDiverged } = await import('./core.ts');
    copyExtrasOverlaySkipDiverged(tmpSrc, tmpDst, new Set(), new Set(['STATE.md']));

    expect(readFileSync(join(tmpDst, 'STATE.md'), 'utf8')).toBe('trusted local\n');
  });
});

// copyExtrasFilteredPreservingBy: repo-side dir/file type-flip guard
// ---------------------------------------------------------------------------

describe('copyExtrasFilteredPreservingBy repo-side dir/file type-flip guard', () => {
  let tmpSrc: string;
  let tmpDst: string;

  beforeEach(() => {
    tmpSrc = mkdtempSync(join(tmpdir(), 'nomad-core-typeflip-src-'));
    tmpDst = mkdtempSync(join(tmpdir(), 'nomad-core-typeflip-dst-'));
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpSrc, { recursive: true, force: true });
    rmSync(tmpDst, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')(
    'puts a link in place of a single shared file',
    async () => {
      const src = join(tmpSrc, 'CLAUDE.md');
      const dst = join(tmpDst, 'CLAUDE.md');
      symlinkSync('other.md', src);
      writeFileSync(dst, 'local\n');

      const { copyExtrasFilteredPreservingBy } = await import('./core.ts');
      copyExtrasFilteredPreservingBy(src, dst, () => false);

      expect(readlinkSync(dst)).toBe('other.md');
    },
  );

  it('throws NomadFatal with recovery advice when repo src is a FILE but local dst is a directory', async () => {
    // copySharedLinkPull feeds single-FILE sources (CLAUDE.md, my-statusline.cjs)
    // through this primitive. Simulate the top-level type flip directly: a
    // FILE src colliding with a pre-existing DIRECTORY dst. Without the guard,
    // prunePreservingBy's readdirSync(dst) + lstatSync(join(src, name)) raises
    // a raw ENOTDIR instead of an actionable message.
    rmSync(tmpSrc, { recursive: true, force: true });
    writeFileSync(tmpSrc, '# a file, not a directory\n');
    mkdirSync(join(tmpDst, 'nested'), { recursive: true });
    writeFileSync(join(tmpDst, 'nested', 'existing.md'), 'local\n');

    const { copyExtrasFilteredPreservingBy } = await import('./core.ts');
    const { NomadFatal } = await import('../../core/utils.ts');
    expect(() => copyExtrasFilteredPreservingBy(tmpSrc, tmpDst, () => false)).toThrow(NomadFatal);
    try {
      copyExtrasFilteredPreservingBy(tmpSrc, tmpDst, () => false);
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain(tmpSrc);
      expect(message).toContain(tmpDst);
      expect(message).toContain('move the local directory aside');
    }
  });

  it('same-type overlay (both directories) is unaffected by the guard', async () => {
    writeFileSync(join(tmpSrc, 'PLAN.md'), '# plan\n');
    writeFileSync(join(tmpDst, 'preserve-me.md'), 'local only\n');

    const { copyExtrasFilteredPreservingBy } = await import('./core.ts');
    expect(() =>
      copyExtrasFilteredPreservingBy(tmpSrc, tmpDst, (name) => name === 'preserve-me.md'),
    ).not.toThrow();

    expect(existsSync(join(tmpDst, 'PLAN.md'))).toBe(true);
    expect(existsSync(join(tmpDst, 'preserve-me.md'))).toBe(true);
  });
});
