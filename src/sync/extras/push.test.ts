import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('remapExtrasPush (integration)', () => {
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;
  let testHome: string;
  let repoUnderHome: string;
  let sharedExtras: string;
  let projectRoot: string;
  let cacheBase: string;
  let mapPath: string;

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    testHome = mkdtempSync(join(tmpdir(), 'nomad-extras-push-test-home-'));
    process.env.HOME = testHome;
    process.env.NOMAD_HOST = 'test-host';
    repoUnderHome = join(testHome, 'claude-nomad');
    sharedExtras = join(repoUnderHome, 'shared', 'extras');
    projectRoot = join(testHome, 'fake-project');
    cacheBase = join(testHome, '.cache', 'claude-nomad', 'backup');
    mapPath = join(repoUnderHome, 'path-map.json');
    mkdirSync(sharedExtras, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalNomadHost !== undefined) process.env.NOMAD_HOST = originalNomadHost;
    else delete process.env.NOMAD_HOST;
    rmSync(testHome, { recursive: true, force: true });
  });

  // Links need extra rights on native Windows.
  it.skipIf(process.platform === 'win32').each([
    ['nothing', 'nowhere'],
    ['a file', 'new.md'],
    ['itself', 'f.md'],
  ])('sends the rest when a synced file became a link to %s', async (_what, target) => {
    const [plan, synced] = [join(projectRoot, '.planning'), join(sharedExtras, 'foo', '.planning')];
    for (const dir of [plan, synced]) mkdirSync(join(dir, 'd'), { recursive: true });
    for (const name of ['f.md', 'd/x.md']) writeFileSync(join(synced, name), 'theirs\n');
    writeFileSync(join(plan, 'new.md'), 'new\n');
    symlinkSync(target, join(plan, 'f.md'));
    symlinkSync('../new.md', join(plan, 'd', 'x.md'));
    symlinkSync('nowhere', join(plan, 'only-here.md'));
    const projects = { foo: { 'test-host': projectRoot } };
    writeFileSync(mapPath, JSON.stringify({ projects, extras: { foo: ['.planning'] } }));
    const said: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line) => void said.push(String(line)));

    const { remapExtrasPush } = await import('./extras.ts');
    for (const dryRun of [true, false]) {
      said.length = 0;
      remapExtrasPush('20261224-000000', { dryRun });
      expect(said).toHaveLength(2);
      for (const name of ['f.md', join('d', 'x.md')]) {
        const line = said.find((l) => l.includes(`does not send the link ${join(plan, name)}: `));
        expect(line).toContain(`delete ${join(synced, name)}, then push again`);
      }
    }

    for (const name of ['f.md', 'd/x.md']) {
      expect(lstatSync(join(synced, name)).isFile()).toBe(true);
      expect(readFileSync(join(synced, name), 'utf8')).toBe('theirs\n');
    }
    expect(readFileSync(join(synced, 'new.md'), 'utf8')).toBe('new\n');
    expect(readlinkSync(join(synced, 'only-here.md'))).toBe('nowhere');
  });

  it.skipIf(process.platform === 'win32')(
    'does not advise to delete a synced folder that became a link here',
    async () => {
      const [plan, synced] = [join(projectRoot, '.planning'), join(sharedExtras, 'foo/.planning')];
      mkdirSync(plan);
      mkdirSync(join(synced, 'd'), { recursive: true });
      symlinkSync('nowhere', join(plan, 'd'));
      const projects = { foo: { 'test-host': projectRoot } };
      writeFileSync(mapPath, JSON.stringify({ projects, extras: { foo: ['.planning'] } }));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { remapExtrasPush } = await import('./extras.ts');
      remapExtrasPush('20261224-000000');
      const said = errors.mock.calls.join('\n');
      expect(said).toContain(`push does not send the link ${join(plan, 'd')}: `);
      expect(said).not.toContain('delete');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'sends a link in a CLAUDE.md folder, and a dry run does not say otherwise',
    async () => {
      const [here, synced] = [join(projectRoot, 'CLAUDE.md'), join(sharedExtras, 'foo/CLAUDE.md')];
      for (const dir of [here, synced]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(synced, 'x.md'), 'x\n');
      symlinkSync('y.md', join(here, 'x.md'));
      const projects = { foo: { 'test-host': projectRoot } };
      writeFileSync(mapPath, JSON.stringify({ projects, extras: { foo: ['CLAUDE.md'] } }));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { remapExtrasPush } = await import('./extras.ts');
      remapExtrasPush('20261224-000000', { dryRun: true });
      expect(errors).not.toHaveBeenCalled();
      remapExtrasPush('20261224-000000');
      expect(readlinkSync(join(synced, 'x.md'))).toBe('y.md');
    },
  );

  it('copies <localRoot>/.planning/ into shared/extras/<logical>/.planning/ byte-equal', async () => {
    mkdirSync(join(projectRoot, '.planning'), { recursive: true });
    writeFileSync(join(projectRoot, '.planning', 'PLAN.md'), '# plan\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20260522-110000');

    const repoFile = join(sharedExtras, 'foo', '.planning', 'PLAN.md');
    expect(existsSync(repoFile)).toBe(true);
    expect(readFileSync(repoFile, 'utf8')).toBe('# plan\n');
    // Wet copy records the `<logical>/<dirname>` item in `pushed`.
    expect(result).toEqual({
      unmapped: 0,
      skipped: 0,
      pushed: ['foo/.planning'],
      wouldPush: [],
    });
  });

  it('skips non-whitelisted dir names (SUPPORTED_EXTRAS guard) with no log line', async () => {
    mkdirSync(join(projectRoot, 'node_modules'), { recursive: true });
    writeFileSync(join(projectRoot, 'node_modules', 'evil.js'), '// evil\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['node_modules'] },
      }) + '\n',
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20260522-110001');

    expect(existsSync(join(sharedExtras, 'foo', 'node_modules'))).toBe(false);
    // The skipped count still increments (unaffected by quiet) ...
    expect(result).toMatchObject({ unmapped: 0, skipped: 1 });
    expect(result.pushed).toEqual([]);
    expect(result.wouldPush).toEqual([]);
    // ... but the per-skip narration was removed (skips are silent, counted
    // only), so no SUPPORTED_EXTRAS skip line reaches the console.
    const skipLine = logSpy.mock.calls
      .map((args) => args.join(' '))
      .find((line) => line.includes('node_modules') && line.includes('SUPPORTED_EXTRAS'));
    expect(skipLine).toBeUndefined();
  });

  it('counts unmapped projects (TBD host path) and does not copy', async () => {
    mkdirSync(join(projectRoot, '.planning'), { recursive: true });
    writeFileSync(join(projectRoot, '.planning', 'PLAN.md'), '# plan\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': 'TBD' } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20260522-110002');

    expect(result).toEqual({ unmapped: 1, skipped: 0, pushed: [], wouldPush: [] });
    expect(existsSync(join(sharedExtras, 'foo'))).toBe(false);
  });

  it('dry-run mode: no write to shared/extras and no backup files created', async () => {
    mkdirSync(join(projectRoot, '.planning'), { recursive: true });
    writeFileSync(join(projectRoot, '.planning', 'PLAN.md'), '# plan\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20260522-110003', { dryRun: true });

    // dryRun records the would-be-pushed item in `wouldPush`, copies nothing.
    expect(result).toEqual({ unmapped: 0, skipped: 0, pushed: [], wouldPush: ['foo/.planning'] });
    expect(existsSync(join(sharedExtras, 'foo'))).toBe(false);
    expect(existsSync(join(cacheBase, '20260522-110003'))).toBe(false);
  });

  it('absence of extras key is a clean no-op (opt-in extras are additive)', async () => {
    writeFileSync(
      mapPath,
      JSON.stringify({ projects: { foo: { 'test-host': projectRoot } } }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20260522-110004');

    expect(result).toEqual({ unmapped: 0, skipped: 0, pushed: [], wouldPush: [] });
    expect(existsSync(join(sharedExtras, 'foo'))).toBe(false);
  });

  it('backs up prior shared/extras content to .../backup/<ts>/repo/ before copy', async () => {
    // Overlay push: old.md is repo-only (no local counterpart). The backup
    // still snapshots the dst before the copy; but the overlay leaves old.md
    // alive in the repo (no rmSync) while new.md is written from the local src.
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'old.md'), 'old\n');
    mkdirSync(join(projectRoot, '.planning'), { recursive: true });
    writeFileSync(join(projectRoot, '.planning', 'new.md'), 'new\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    remapExtrasPush('20260522-110005');

    const backupOld = join(
      cacheBase,
      '20260522-110005',
      'repo',
      'shared',
      'extras',
      'foo',
      '.planning',
      'old.md',
    );
    expect(existsSync(backupOld)).toBe(true);
    expect(readFileSync(backupOld, 'utf8')).toBe('old\n');

    // Overlay copy: old.md survives in the repo (repo-only files are preserved).
    expect(existsSync(join(sharedExtras, 'foo', '.planning', 'old.md'))).toBe(true);
    expect(readFileSync(join(sharedExtras, 'foo', '.planning', 'new.md'), 'utf8')).toBe('new\n');
  });

  it('.planning push overlay: a repo-only file (absent locally) survives the push (TDD acceptance 3)', async () => {
    // Seed a repo-side file with NO local counterpart. The overlay must leave
    // it untouched. This is the primary TDD acceptance criterion for plan 03.
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'repo-only.md'), 'repo content\n');
    // Local .planning exists but does NOT contain repo-only.md.
    mkdirSync(join(projectRoot, '.planning'), { recursive: true });
    writeFileSync(join(projectRoot, '.planning', 'local.md'), 'local\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    remapExtrasPush('20260522-tdd3-survive');

    // repo-only.md must still exist in the repo after the push.
    expect(existsSync(join(sharedExtras, 'foo', '.planning', 'repo-only.md'))).toBe(true);
    expect(readFileSync(join(sharedExtras, 'foo', '.planning', 'repo-only.md'), 'utf8')).toBe(
      'repo content\n',
    );
    // The local file was also copied into the repo (overlay overwrite).
    expect(existsSync(join(sharedExtras, 'foo', '.planning', 'local.md'))).toBe(true);
  });

  it('.planning push overlay: a local edit is copied into the repo (overlay overwrite preserved)', async () => {
    // A file exists in both local and repo with different content. After push,
    // the repo should have the local version (overlay overwrites existing entries).
    mkdirSync(join(sharedExtras, 'foo', '.planning'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.planning', 'PLAN.md'), 'old repo version\n');
    mkdirSync(join(projectRoot, '.planning'), { recursive: true });
    writeFileSync(join(projectRoot, '.planning', 'PLAN.md'), 'new local version\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    remapExtrasPush('20260522-tdd3-overwrite');

    // The local edit overwrote the repo file.
    expect(readFileSync(join(sharedExtras, 'foo', '.planning', 'PLAN.md'), 'utf8')).toBe(
      'new local version\n',
    );
  });

  it('silently skips dirnames whose src directory does not exist on this host', async () => {
    // Host opted into `.planning` but hasn't created the dir yet (first-time
    // scenario). Push must silently continue so "opting in is safe even with
    // no content yet" holds. <projectRoot>/.planning intentionally NOT created.
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );
    const { remapExtrasPush } = await import('./extras.ts');
    expect(() => remapExtrasPush('20260522-no-src-push')).not.toThrow();
    expect(existsSync(join(sharedExtras, 'foo', '.planning'))).toBe(false);
  });

  it('copies a single root file <localRoot>/CLAUDE.md into shared/extras/<logical>/CLAUDE.md, creating the missing logical dir', async () => {
    // Single-file extras case. shared/extras/foo/ does NOT pre-exist; a real
    // gap (cpSync recursive must create the intermediate parent for a file
    // copy) would surface here as an ENOENT.
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# project rules\n');
    expect(existsSync(join(sharedExtras, 'foo'))).toBe(false);
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['CLAUDE.md'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20260522-110006');

    const repoFile = join(sharedExtras, 'foo', 'CLAUDE.md');
    expect(existsSync(repoFile)).toBe(true);
    expect(readFileSync(repoFile, 'utf8')).toBe('# project rules\n');
    expect(result).toEqual({
      unmapped: 0,
      skipped: 0,
      pushed: ['foo/CLAUDE.md'],
      wouldPush: [],
    });
  });

  it('.claude extra: filters NEVER_SYNC host-local state, copies config; pushed contains foo/.claude', async () => {
    // Integration test: remapExtrasPush must filter the .claude extra against
    // the full NEVER_SYNC boundary so host-local secrets AND ephemeral state
    // (shell-snapshots, sessions) never reach the repo, while config does.
    const claudeDir = join(projectRoot, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'settings.json'), '{"model":"claude-opus-4-5"}\n');
    writeFileSync(join(claudeDir, 'settings.local.json'), 'secret=localonly\n');
    mkdirSync(join(claudeDir, 'shell-snapshots'), { recursive: true });
    writeFileSync(join(claudeDir, 'shell-snapshots', 'snap.sh'), 'export TOKEN=abc\n');
    mkdirSync(join(claudeDir, 'sessions'), { recursive: true });
    writeFileSync(join(claudeDir, 'sessions', 's.json'), '{}\n');
    writeFileSync(join(claudeDir, 'scheduled_tasks.lock'), '{"pid":1}\n');
    mkdirSync(join(claudeDir, 'projects', 'enc'), { recursive: true });
    writeFileSync(join(claudeDir, 'projects', 'enc', 'transcript.jsonl'), '{"secret":1}\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.claude'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20260522-110007');

    // settings.local.json (ALWAYS_NEVER_SYNC) must NOT be staged.
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'settings.local.json'))).toBe(false);
    // NEVER_SYNC-only ephemeral state must NOT be staged.
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'shell-snapshots'))).toBe(false);
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'sessions'))).toBe(false);
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'scheduled_tasks.lock'))).toBe(false);
    // projects/ (transcripts) must NOT be staged: in CLAUDE_EXTRA_NEVER_SYNC.
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'projects'))).toBe(false);
    // settings.json (config) must be present.
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'settings.json'))).toBe(true);
    expect(readFileSync(join(sharedExtras, 'foo', '.claude', 'settings.json'), 'utf8')).toBe(
      '{"model":"claude-opus-4-5"}\n',
    );
    // pushed must report the item.
    expect(result).toEqual({
      unmapped: 0,
      skipped: 0,
      pushed: ['foo/.claude'],
      wouldPush: [],
    });
  });

  it('.claude extra: skips the root worktrees dir but keeps a nested config dir of that name', async () => {
    const wt = join(projectRoot, '.claude', 'worktrees', 'feature');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: /elsewhere\n');
    writeFileSync(join(wt, 'index.ts'), 'code\n');
    writeFileSync(join(projectRoot, '.claude', 'settings.json'), '{}\n');
    mkdirSync(join(projectRoot, '.claude', 'commands', 'worktrees'), { recursive: true });
    writeFileSync(join(projectRoot, '.claude', 'commands', 'worktrees', 'a.md'), '# cmd\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.claude'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    remapExtrasPush('20261120-wt');

    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'worktrees'))).toBe(false);
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'settings.json'))).toBe(true);
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'commands', 'worktrees', 'a.md'))).toBe(
      true,
    );
  });

  it.each([
    ['link', false],
    ['file', false],
    ['link', true],
  ])('.claude that is a %s is left alone with a warning (dry run %s)', async (kind, dryRun) => {
    const outside = join(testHome, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'a.md'), 'outside\n');
    const claude = join(projectRoot, '.claude');
    if (kind === 'link') symlinkSync(outside, claude);
    else writeFileSync(claude, 'file\n');
    mkdirSync(join(sharedExtras, 'foo', '.claude'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.claude', 'kept.md'), 'kept\n');
    const projects = { foo: { 'test-host': projectRoot } };
    writeFileSync(mapPath, JSON.stringify({ projects, extras: { foo: ['.claude'] } }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20261218-link', { dryRun });

    expect([...result.pushed, ...result.wouldPush]).toEqual([]);
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      `${claude} is a link or a file, not a real folder, so push ${dryRun ? 'would send' : 'sent'} nothing from it.`,
    );
    expect(readFileSync(join(sharedExtras, 'foo', '.claude', 'kept.md'), 'utf8')).toBe('kept\n');
    expect(existsSync(join(sharedExtras, 'foo', '.claude', 'a.md'))).toBe(false);
  });

  it.each([
    [false, 'push sends what changed there as it is'],
    [true, 'push would send what changed there as it is'],
  ])(
    '.claude that links to its own synced copy says what push does (dry run %s)',
    async (dryRun, text) => {
      const copy = join(sharedExtras, 'foo', '.claude');
      mkdirSync(copy, { recursive: true });
      writeFileSync(join(copy, 'a.md'), 'a\n');
      symlinkSync(copy, join(projectRoot, '.claude'));
      const projects = { foo: { 'test-host': projectRoot } };
      writeFileSync(mapPath, JSON.stringify({ projects, extras: { foo: ['.claude'] } }));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const { remapExtrasPush, remapExtrasPull } = await import('./extras.ts');
      remapExtrasPush('20261218-live', { dryRun });

      const said = errorSpy.mock.calls.flat().join('\n');
      expect(said).toContain(text);
      expect(said).not.toContain('nothing from it');
      // The message promises that a pull puts a real folder there.
      remapExtrasPull('20261218-live-pull');
      expect(lstatSync(join(projectRoot, '.claude')).isDirectory()).toBe(true);
      expect(readFileSync(join(projectRoot, '.claude', 'a.md'), 'utf8')).toBe('a\n');
      expect(readFileSync(join(copy, 'a.md'), 'utf8')).toBe('a\n');
    },
  );

  it('.claude in a dry run is listed, with nothing written or backed up', async () => {
    mkdirSync(join(projectRoot, '.claude'));
    writeFileSync(join(projectRoot, '.claude', 'a.md'), 'new\n');
    mkdirSync(join(sharedExtras, 'foo', '.claude'), { recursive: true });
    writeFileSync(join(sharedExtras, 'foo', '.claude', 'a.md'), 'old\n');
    const projects = { foo: { 'test-host': projectRoot } };
    writeFileSync(mapPath, JSON.stringify({ projects, extras: { foo: ['.claude'] } }));

    const { remapExtrasPush } = await import('./extras.ts');
    const result = remapExtrasPush('20261218-dry', { dryRun: true });

    expect([result.pushed, result.wouldPush]).toEqual([[], ['foo/.claude']]);
    expect(readFileSync(join(sharedExtras, 'foo', '.claude', 'a.md'), 'utf8')).toBe('old\n');
    expect(existsSync(join(cacheBase, '20261218-dry'))).toBe(false);
  });

  it('.planning push excludes ALWAYS_NEVER_SYNC files from the repo working tree', async () => {
    // A secret file with an ALWAYS_NEVER_SYNC basename in .planning must never
    // reach the repo working tree on push, even before the allow-list gate.
    // The filtered overlay strips it at the copy layer so no residue accumulates.
    const planningDir = join(projectRoot, '.planning');
    mkdirSync(planningDir, { recursive: true });
    writeFileSync(join(planningDir, 'PLAN.md'), '# plan\n');
    writeFileSync(join(planningDir, '.credentials.json'), '{"secret":"keep-off-repo"}\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    remapExtrasPush('20260522-wr02-filter');

    // Normal file was pushed.
    expect(existsSync(join(sharedExtras, 'foo', '.planning', 'PLAN.md'))).toBe(true);
    // ALWAYS_NEVER_SYNC file must NOT be in the repo working tree.
    expect(existsSync(join(sharedExtras, 'foo', '.planning', '.credentials.json'))).toBe(false);
  });

  it('.planning extra: keeps todos/ on push (NEVER_SYNC widening must not leak onto .planning)', async () => {
    // Regression guard for the per-extra denylist: .planning keeps the narrow
    // ALWAYS_NEVER_SYNC subset, so its legitimate todos/ GSD content still syncs.
    const planningDir = join(projectRoot, '.planning');
    mkdirSync(join(planningDir, 'todos'), { recursive: true });
    writeFileSync(join(planningDir, 'todos', 'task.md'), '# task\n');
    writeFileSync(join(planningDir, 'PLAN.md'), '# plan\n');
    writeFileSync(
      mapPath,
      JSON.stringify({
        projects: { foo: { 'test-host': projectRoot } },
        extras: { foo: ['.planning'] },
      }) + '\n',
    );

    const { remapExtrasPush } = await import('./extras.ts');
    remapExtrasPush('20260522-110008');

    expect(existsSync(join(sharedExtras, 'foo', '.planning', 'todos', 'task.md'))).toBe(true);
    expect(existsSync(join(sharedExtras, 'foo', '.planning', 'PLAN.md'))).toBe(true);
  });
});
