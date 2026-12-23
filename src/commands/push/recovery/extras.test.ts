import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PathMap } from '../../../core/config.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import type { Finding } from '../gitleaks.scan.ts';
import type { LeakVerdict } from '../leak-verdict.ts';
import { findingKey, type FindingAction } from './seams.ts';

/** What the fake scanner below takes for a secret. */
const SECRET = 'SECRET-one';
const isPosix = process.platform !== 'win32';

/** The findings of a scanner that knows one rule, with the real values as `scanFile` gives them. */
function scanText(text: string, file: string): Finding[] {
  return text.split('\n').flatMap((line, i) =>
    [...line.matchAll(/SECRET-\w+/g)].map((m) => ({
      RuleID: 'fake-rule',
      File: file,
      StartLine: i + 1,
      StartColumn: m.index + 1,
      EndColumn: m.index + m[0].length,
      Match: m[0],
      Secret: m[0],
      Fingerprint: `${file}:fake-rule:${i + 1}`,
    })),
  );
}

const scan = (path: string): Finding[] => scanText(readFileSync(path, 'utf8'), path);

describe('Redact for files outside a session', () => {
  let root: string;
  let repo: string;
  let proj: string;
  let map: PathMap;
  let printed: string[];

  /** Write `text` to a file, making its folder. */
  function put(path: string, text: string | Buffer): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  /** Put a file in the project and the copy push made of it in the sync repo. */
  function putBoth(rel: string, text: string | Buffer, staged = text): [string, string] {
    return [put(join(proj, rel), text), put(join(repo, 'shared/extras/p', rel), staged)];
  }

  /** What a push would report for the sync repo as it is now. */
  function scanVerdict(): LeakVerdict {
    const names = readdirSync(repo, { recursive: true, encoding: 'utf8' });
    const files = names
      .map((name) => name.replaceAll('\\', '/'))
      .filter((name) => !/^\.git(\/|$)/.test(name) && statSync(join(repo, name)).isFile());
    const findings = files
      .flatMap((name) => scanText(readFileSync(join(repo, name), 'utf8'), name))
      .map((f) => ({ ...f, Match: 'REDACTED', Secret: 'REDACTED' }));
    return { leak: findings.length > 0, verdictRow: '', recovery: 'leak', findings };
  }

  /** Run leak recovery, answering its questions with `keys`; Enter after that. */
  async function recover(keys: string[], redactAll = false): Promise<string[]> {
    const { resolveLeakFindings } = await import('./recovery.ts');
    const asked: string[] = [];
    await resolveLeakFindings(scanVerdict(), 'ts-1', map, {
      isTTYCheck: () => true,
      makePrompt: () => (text) => {
        asked.push(text);
        printed.push(text);
        return Promise.resolve(keys.shift() ?? '');
      },
      printLegend: () => undefined,
      redactAll,
      scan,
      scanVerdict,
    });
    return asked;
  }

  beforeEach(() => {
    vi.resetModules();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'nomad-extras-redact-')));
    repo = join(root, 'claude-nomad');
    proj = join(root, 'work', 'p');
    mkdirSync(proj, { recursive: true });
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
    vi.stubEnv('NOMAD_REPO', repo);
    vi.stubEnv('NOMAD_HOST', 'test-host');
    map = {
      projects: { p: { 'test-host': proj } },
      extras: { p: ['.planning', '.claude', 'CLAUDE.md'] },
    };
    printed = [];
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((text) => {
        printed.push(String(text));
        return true;
      });
    }
    for (const name of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, name).mockImplementation((...args) => void printed.push(args.join(' ')));
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** Everything saved in the backup folder, by content. */
  function backups(): string[] {
    const base = join(root, '.cache/claude-nomad/backup/ts-1');
    if (!existsSync(base)) return [];
    return readdirSync(base, { recursive: true, encoding: 'utf8' })
      .map((name) => join(base, name))
      .filter((path) => statSync(path).isFile())
      .map((path) => readFileSync(path, 'utf8'));
  }

  it.each(['.planning/deep/n.md', '.claude/rules/r.md', 'CLAUDE.md'])(
    'cleans %s in the project and in the sync repo, and saves the original',
    async (rel) => {
      const text = `a ${SECRET} b SECRET-two\nc ${SECRET}\n`;
      const [local, staged] = putBoth(rel, text);

      const asked = await recover(['r', 'r', 'r']);

      expect(asked).toHaveLength(3);
      expect(asked[0]).toContain('[R]edact  [A]llow  [S]kip');
      const clean = 'a [REDACTED:fake-rule] b [REDACTED:fake-rule]\nc [REDACTED:fake-rule]\n';
      expect(readFileSync(local, 'utf8')).toBe(clean);
      expect(readFileSync(staged, 'utf8')).toBe(clean);
      expect(backups()).toEqual([text]);
      const said = printed.join('\n');
      expect(said).toContain(`redacted ${local}`);
      expect(said).not.toContain(SECRET);
    },
  );

  it('asks again after a key the menu does not offer, without repeating the key', async () => {
    const [local] = putBoth('.planning/n.md', SECRET);

    const asked = await recover(['d', 'pasted-secret', 'r']);

    expect(asked).toHaveLength(3);
    expect(asked[1]).toContain('Type one of: R, A, S');
    expect(printed.join('\n')).not.toContain('pasted-secret');
    expect(readFileSync(local, 'utf8')).toBe('[REDACTED:fake-rule]');
  });

  it('redacts each copy by itself when they differ, and replaces neither', async () => {
    const [local, staged] = putBoth('.planning/n.md', `mine ${SECRET}`, 'theirs SECRET-two');
    await recover(['r']);
    expect(readFileSync(local, 'utf8')).toBe('mine [REDACTED:fake-rule]');
    expect(readFileSync(staged, 'utf8')).toBe('theirs [REDACTED:fake-rule]');
  });

  it('cleans the staged copy when the project file is already clean', async () => {
    const [local, staged] = putBoth('.planning/n.md', 'edited', `old ${SECRET}`);
    await recover(['r']);
    expect(readFileSync(local, 'utf8')).toBe('edited');
    expect(readFileSync(staged, 'utf8')).toBe('old [REDACTED:fake-rule]');
    expect(printed.join('\n')).not.toContain(`redacted ${local}`);
  });

  it('keeps every other byte of a file that is not UTF-8, its line ends and its mode', async () => {
    const around = Buffer.from([0x0d, 0x0a, 0x63, 0xe9, 0xff, 0x0d, 0x0a]);
    const [local, staged] = putBoth(
      '.planning/n.md',
      Buffer.concat([around, Buffer.from(SECRET), around]),
    );
    const { mode } = statSync(local);
    await recover(['r']);
    const clean = Buffer.concat([around, Buffer.from('[REDACTED:fake-rule]'), around]);
    expect(readFileSync(local)).toEqual(clean);
    expect(readFileSync(staged)).toEqual(clean);
    expect(statSync(local).mode).toBe(mode);
  });

  it('redacts project files with --redact-all, each file once', async () => {
    const [plan] = putBoth('.planning/n.md', `${SECRET}\nSECRET-two`);
    const [claude] = putBoth('CLAUDE.md', SECRET);
    await recover([], true);
    expect(readFileSync(plan, 'utf8')).toBe('[REDACTED:fake-rule]\n[REDACTED:fake-rule]');
    expect(readFileSync(claude, 'utf8')).toBe('[REDACTED:fake-rule]');
    expect(printed.join('\n').split(`redacted ${plan}`)).toHaveLength(2);
    expect(printed.join('\n')).not.toContain('could not remove');
  });

  it('changes nothing with --redact-all when one file cannot be redacted, and names it', async () => {
    const [plan] = putBoth('.planning/n.md', SECRET);
    put(join(repo, 'hosts/h.json'), SECRET);
    await expect(recover([], true)).rejects.toThrow(/hosts\/h\.json: nomad does not change/);
    expect(readFileSync(plan, 'utf8')).toBe(SECRET);
    expect(backups()).toEqual([]);
  });

  /** Ask about the one finding there is with `r`, then skip. Returns the question. */
  async function askBlocked(): Promise<string> {
    const asked: string[] = [];
    const keys = ['r', 's'];
    const { resolveLeakFindings } = await import('./recovery.ts');
    const run = resolveLeakFindings(scanVerdict(), 'ts-1', map, {
      isTTYCheck: () => true,
      makePrompt: () => (text) => {
        asked.push(text);
        return Promise.resolve(keys.shift() ?? '');
      },
      printLegend: () => undefined,
      scan,
      scanVerdict,
    });
    await expect(run).rejects.toMatchObject({ code: EXIT.LEAK_BLOCKED });
    expect(asked).toHaveLength(2);
    expect(asked[0]).not.toContain('[R]edact');
    expect(asked[1]).toContain('Type one of: A, S');
    return asked[0];
  }

  it.each(['hosts/h.json', 'shared/settings.base.json', 'path-map.json', 'shared/projects/x'])(
    'does not offer Redact for %s, and names the file in the sync repo',
    async (name) => {
      put(join(repo, name), SECRET);
      expect(await askBlocked()).toContain(`Remove the secret from ${join(repo, name)} yourself`);
      expect(readFileSync(join(repo, name), 'utf8')).toBe(SECRET);
    },
  );

  it.each([
    ['linux', false],
    ['win32', true],
  ])('names the copy push sends of a shared file on %s', async (platform, isLocal) => {
    const local = put(join(root, '.claude/CLAUDE.md'), SECRET);
    const shared = put(join(repo, 'shared/CLAUDE.md'), SECRET);
    const { redactBlocker } = await import('./by-hand.ts');
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
    const note = redactBlocker(scanText(SECRET, 'shared/CLAUDE.md')[0], map);
    expect(note).toContain(`Remove the secret from ${isLocal ? local : shared} yourself`);
  });

  it('names the local file for a session with a name nomad cannot use, and for a loose skill', async () => {
    const { encodePath } = await import('../../../core/utils.json.ts');
    const { redactBlocker } = await import('./by-hand.ts');
    const session = put(join(root, '.claude/projects', encodePath(proj), 'a.b.jsonl'), SECRET);
    const skill = put(join(root, '.claude/skills/loose.md'), SECRET);
    const note = (file: string): string => String(redactBlocker(scanText(SECRET, file)[0], map));
    expect(note('shared/projects/p/a.b.jsonl')).toContain(session);
    expect(note('shared/skills/loose.md')).toContain(skill);
  });

  it('does not offer Redact for a memory note or skill that is not on this machine', async () => {
    put(join(repo, 'shared/skills/s/SKILL.md'), SECRET);
    expect(await askBlocked()).toContain('skill file s/SKILL.md: local file not found');
    rmSync(join(repo, 'shared'), { recursive: true });
    put(join(repo, 'shared/projects/p/memory/n.md'), SECRET);
    expect(await askBlocked()).toContain('memory file p/memory/n.md: local file not found');
  });

  it('does not offer Redact when the project file is gone, and names the one in the sync repo', async () => {
    const staged = put(join(repo, 'shared/extras/p/.planning/n.md'), SECRET);
    const question = await askBlocked();
    expect(question).toContain('the file in your project is missing or cannot be changed');
    expect(question).toContain(staged);
  });

  it('does not offer Redact when the project has a folder in its place', async () => {
    put(join(repo, 'shared/extras/p/.planning/n.md'), SECRET);
    mkdirSync(join(proj, '.planning/n.md'), { recursive: true });
    expect(await askBlocked()).toContain('it is not a regular file');
  });

  it('does not offer Redact for a file of a project that is not set up to sync it', async () => {
    putBoth('.planning/n.md', SECRET);
    map.extras = undefined;
    expect(await askBlocked()).toContain('this machine does not sync that project file');
  });

  it.runIf(isPosix)(
    'leaves a file behind a link alone, and names the path in the project',
    async () => {
      const outside = put(join(root, 'outside/n.md'), SECRET);
      put(join(repo, 'shared/extras/p/.planning/n.md'), SECRET);
      symlinkSync(join(root, 'outside'), join(proj, '.planning'));
      const question = await askBlocked();
      expect(question).toContain('it is reached through a link');
      expect(question).toContain(join(proj, '.planning/n.md'));
      expect(readFileSync(outside, 'utf8')).toBe(SECRET);
    },
  );

  it.runIf(isPosix)('redacts in a project folder that is itself a link', async () => {
    const real = join(root, 'real');
    rmSync(proj, { recursive: true });
    mkdirSync(real);
    symlinkSync(real, proj);
    putBoth('.planning/n.md', SECRET);
    await recover(['r']);
    expect(readFileSync(join(real, '.planning/n.md'), 'utf8')).toBe('[REDACTED:fake-rule]');
  });

  it.runIf(isPosix)('does not write through a link in the sync repo', async () => {
    const outside = put(join(root, 'outside/n.md'), SECRET);
    put(join(proj, '.planning/n.md'), SECRET);
    mkdirSync(join(repo, 'shared/extras/p'), { recursive: true });
    symlinkSync(join(root, 'outside'), join(repo, 'shared/extras/p/.planning'));
    const { applyExtraRedact } = await import('./extras.ts');
    const finding = scanText(SECRET, 'shared/extras/p/.planning/n.md')[0];
    expect(applyExtraRedact(finding, 'ts-1', map, scan)).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe(SECRET);
    expect(printed.join('\n')).toContain('the copy in the sync repo is not a regular file');
  });

  it('does not follow a finding path or a project path out of its folder', async () => {
    const { extraFileOf } = await import('./extras.ts');
    const at = (file: string): Finding => scanText(SECRET, file)[0];
    expect(extraFileOf(at('shared/extras/p/.planning/../../x'), map)).toBeNull();
    expect(extraFileOf(at('shared/extras/p/src/x'), map)).toBeNull();
    expect(extraFileOf(at('shared/extras/q/.planning/x'), map)).toBeNull();
    map.projects.p['test-host'] = `${proj}/../other`;
    expect(() => extraFileOf(at('shared/extras/p/.planning/x'), map)).toThrow(/invalid localRoot/);
    map = { projects: { 'a/b': { 'test-host': proj } }, extras: { 'a/b': ['.planning'] } };
    expect(() => extraFileOf(at('shared/extras/a/b/.planning/x'), map)).toThrow(/invalid logical/);
  });

  it.each([
    ['cannot find the secret in the file', [{ Match: 'not-there' }]],
    ['finds no secret', []],
    ['fails', null],
  ])('allows nothing else on the line when the scan %s', async (_name, found) => {
    const file = 'shared/extras/p/.planning/n.md';
    const [local, staged] = putBoth('.planning/n.md', `${SECRET} SECRET-two`);
    const { dispatchActions } = await import('./actions.ts');
    const [first, second] = scanText(readFileSync(staged, 'utf8'), file);
    const actions = new Map<string, FindingAction>([
      [findingKey(first), 'redact'],
      [findingKey(second), 'allow'],
    ]);
    const results = found?.map((over) => ({ ...first, ...over }));
    dispatchActions([first, second], actions, {
      ts: 'ts-1',
      map,
      nowMs: Date.now,
      repo,
      scan: () => results ?? null,
    });
    expect(existsSync(join(repo, '.gitleaksignore'))).toBe(false);
    expect(readFileSync(local, 'utf8')).toBe(`${SECRET} SECRET-two`);
    expect(printed.join('\n')).toContain(`could not remove every secret from ${file}`);
  });

  it('writes the Allow of one finding when the other one in the file was redacted', async () => {
    const [, staged] = putBoth('.planning/n.md', `${SECRET} SECRET-two`);
    const { dispatchActions } = await import('./actions.ts');
    const file = 'shared/extras/p/.planning/n.md';
    const [first, second] = scanText(readFileSync(staged, 'utf8'), file);
    const actions = new Map<string, FindingAction>([
      [findingKey(first), 'redact'],
      [findingKey(second), 'allow'],
    ]);
    dispatchActions([first, second], actions, { ts: 'ts-1', map, nowMs: Date.now, repo, scan });
    expect(readFileSync(join(repo, '.gitleaksignore'), 'utf8')).toBe(`${file}:fake-rule:1\n`);
  });
});
