import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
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
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PathMap } from '../../../core/config.ts';
import { encodePath } from '../../../core/utils.json.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { buildSessionAwareFatal, partitionFindings } from '../gitleaks.ts';
import type { LeakVerdict } from '../leak-verdict.ts';
import type { Rewrites } from '../../../sync/remap.base.ts';
import type { RecoveryDeps } from './recovery.ts';
import { findingKey, type FindingAction } from './seams.ts';

/** What the fake scanner below takes for a secret. */
const SECRET = 'SECRET-one';
const isPosix = process.platform !== 'win32';
/** Whether file modes stop this user: not on Windows, and not for root. */
const hasModes = isPosix && process.getuid?.() !== 0;

/** `text` in a form the fake scanner decodes, as gitleaks does with base64. */
const encoded = (text: string): string => `b64:${Buffer.from(text).toString('base64')}`;

/**
 * The findings of a scanner that knows one-line secrets, encoded ones too, and keys of several
 * lines, with the real values as `scanFile` gives them.
 */
function scanText(text: string, file: string): Finding[] {
  return [...text.matchAll(/SECRET-\w+|b64:([\w+/]+=*)|BEGIN[^]*?END/g)].map((m) => {
    const value = m[1] === undefined ? m[0] : Buffer.from(m[1], 'base64').toString();
    const before = text.slice(0, m.index).split('\n');
    const rule = m[0].startsWith('BEGIN') ? 'fake-key' : 'fake-rule';
    return {
      RuleID: rule,
      File: file,
      StartLine: before.length,
      StartColumn: String(before.at(-1)).length + 1,
      EndColumn: String(before.at(-1)).length + m[0].length,
      Match: value,
      Secret: value,
      Tags: m[1] === undefined ? [] : ['decoded:base64', 'decode-depth:1'],
      Fingerprint: `${file}:${rule}:${before.length}`,
    };
  });
}

/** The verdict of a push that found `findings`, with the message it would give. */
function verdictOf(findings: Finding[]): LeakVerdict {
  const { bySession, other } = partitionFindings(findings);
  const recovery = buildSessionAwareFatal(bySession, other);
  return { leak: findings.length > 0, verdictRow: '', recovery, findings };
}

const scan = (path: string): Finding[] => scanText(readFileSync(path, 'utf8'), path);

describe('Redact for files outside a session', () => {
  let root: string;
  let repo: string;
  let proj: string;
  let map: PathMap;
  let printed: string[];

  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repo });
  };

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

  /** The entries in the allow list. */
  function ignored(): string[] {
    const path = join(repo, '.gitleaksignore');
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
  }

  /** Put a file of one kind on this machine, and its copy in the sync repo. */
  function putKind(kind: string, text: string | Buffer): [string, string] {
    if (kind === 'project file') return putBoth('.planning/n.md', text);
    const dir = encodePath(proj);
    put(join(repo, 'path-map.json'), JSON.stringify(map));
    const [local, staged] = {
      skill: ['skills/s/SKILL.md', 'skills/s/SKILL.md'],
      'memory note': [`projects/${dir}/memory/n.md`, 'projects/p/memory/n.md'],
      session: [`projects/${dir}/sid1.jsonl`, 'projects/p/sid1.jsonl'],
    }[kind] ?? ['', ''];
    return [put(join(root, '.claude', local), text), put(join(repo, 'shared', staged), text)];
  }

  /** Put a tool output of a session on this machine, and its copy in the sync repo. */
  function putOutput(text: string): [string, string] {
    putKind('session', 'clean\n');
    const rel = 'sid1/tool-results/o.txt';
    return [
      put(join(root, '.claude/projects', encodePath(proj), rel), text),
      put(join(repo, 'shared/projects/p', rel), text),
    ];
  }

  /** What a push would report for the sync repo as it is now. */
  function scanVerdict(): LeakVerdict {
    const names = readdirSync(repo, { recursive: true, encoding: 'utf8' });
    const files = names
      .map((name) => name.replaceAll('\\', '/'))
      .filter((name) => !/^\.git(\/|$)/.test(name) && statSync(join(repo, name)).isFile());
    const findings = files
      .flatMap((name) => scanText(readFileSync(join(repo, name), 'utf8'), name))
      .filter((f) => !ignored().includes(f.Fingerprint))
      .map((f) => ({ ...f, Match: 'REDACTED', Secret: 'REDACTED' }));
    return verdictOf(findings);
  }

  /** The scan of one file, without what the allow list covers at its place in the sync repo. */
  const scanLikeRepo: ScanFn = (path, opts) =>
    scanText(readFileSync(path, 'utf8'), String(opts?.stagedRel).replaceAll('\\', '/')).filter(
      (f) => !ignored().includes(f.Fingerprint),
    );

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
      nowMs: () => Date.now() + 3_600_000,
      scan: scanLikeRepo,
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
      expect(said).toContain(`redacted 3 secrets in ${local}`);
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
    expect(backups().sort()).toEqual([`mine ${SECRET}`, 'theirs SECRET-two']);
  });

  it('cleans the staged copy when the project file is already clean', async () => {
    const [local, staged] = putBoth('.planning/n.md', 'edited', `old ${SECRET}`);
    await recover(['r']);
    expect(readFileSync(local, 'utf8')).toBe('edited');
    expect(readFileSync(staged, 'utf8')).toBe('old [REDACTED:fake-rule]');
    expect(printed.join('\n')).toContain(`redacted 1 secret in ${staged}`);
    expect(printed.join('\n')).not.toContain(`secret in ${local}`);
    expect(printed.join('\n')).toContain(`your version of ${local} differs`);
  });

  it('is done when only the staged copy had a secret', async () => {
    putBoth('.planning/n.md', 'edited', `old ${SECRET}`);
    const { applyExtraRedact } = await import('./extras.ts');
    const [finding] = scanText(SECRET, 'shared/extras/p/.planning/n.md');
    expect(applyExtraRedact(finding, 'ts-1', map, scan)).toBe(true);
    expect(printed.join('\n')).not.toContain('nothing to redact');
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
    expect(printed.join('\n').split(`redacted 2 secrets in ${plan}`)).toHaveLength(2);
    expect(printed.join('\n')).not.toContain('nothing to redact');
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
    const settings = 'shared/settings.base.json';
    const own = redactBlocker(scanText(SECRET, settings)[0], map);
    expect(own).toContain(`Remove the secret from ${join(repo, settings)} yourself`);
  });

  it('names the local file for a session with a name nomad cannot use, and for a loose skill', async () => {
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
    expect(question).toContain('the file in your project is missing or cannot be opened');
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
    const { extraFileOf } = await import('../source-file.ts');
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
    [
      'cannot find the secret in the file',
      [{ Match: 'not-there' }],
      'could not remove every secret',
    ],
    ['finds no secret', [], 'nothing to redact in'],
    ['fails', null, 're-scan of'],
  ])('allows nothing else on the line when the scan %s', async (_name, found, message) => {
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
    expect(printed.join('\n')).toContain(message);
  });

  const files = ['project file', 'skill', 'memory note'];

  it.each([...files, 'session'])(
    'does not let an Allow cover an encoded secret that Redact cannot remove from a %s',
    async (kind) => {
      const text = `plain ${SECRET} enc ${encoded('SECRET-two')}\n`;
      const [, staged] = putKind(kind, text);
      await expect(recover(['a', 'r', 's', 's'])).rejects.toMatchObject({
        code: EXIT.LEAK_BLOCKED,
      });
      expect(ignored()).toEqual([]);
      expect(readFileSync(staged, 'utf8')).toContain(encoded('SECRET-two'));
      expect(printed.join('\n')).toContain('could not remove every secret from');
      expect(printed.join('\n')).not.toMatch(/✓ .*redacted/);
    },
  );

  it.each([...files, 'session'])(
    'replaces every secret in a %s, also an allowed one, says so first, and ends',
    async (kind) => {
      const [local, staged] = putKind(kind, `ok ${SECRET}\nreal SECRET-two SECRET-two\n`);
      git('add', '-A');
      const asked = await recover(['a', 'r']);
      expect(asked).toHaveLength(2);
      const place = kind === 'session' ? 'session' : 'file';
      const note = `note:  Redact replaces every secret gitleaks finds in this ${place}, also ones you allow`;
      for (const question of asked) expect(question).toContain(note);
      const token = '[REDACTED:fake-rule]';
      expect(readFileSync(local, 'utf8')).toBe(`ok ${token}\nreal ${token} ${token}\n`);
      expect(readFileSync(staged, 'utf8')).toBe(`ok ${token}\nreal ${token} ${token}\n`);
      expect(ignored()).toEqual([]);
      if (kind !== 'session') {
        expect(printed.join('\n')).toContain(`redacted 2 secrets in ${local}; the original is in`);
      }
    },
  );

  it.each([...files, 'session'])(
    'says that Redact replaces older secrets too when a %s has one new one',
    async (kind) => {
      const [local] = putKind(kind, `moved SECRET-old\nnew ${SECRET}\n`);
      const { resolveLeakFindings } = await import('./recovery.ts');
      // The push scan covers only changed lines, so it reports only the new one.
      const { findings, ...rest } = scanVerdict();
      const asked: string[] = [];
      await resolveLeakFindings({ ...rest, findings: findings.slice(1) }, 'ts-1', map, {
        isTTYCheck: () => true,
        makePrompt: () => (text) => {
          asked.push(text);
          return Promise.resolve('r');
        },
        printLegend: () => undefined,
        nowMs: () => Date.now() + 3_600_000,
        scan: scanLikeRepo,
        scanVerdict,
      });
      const place = kind === 'session' ? 'session' : 'file';
      expect(asked).toEqual([
        expect.stringContaining(
          `note:  Redact replaces every secret gitleaks finds in this ${place}, also older ones this push does not ask about`,
        ),
      ]);
      expect(readFileSync(local, 'utf8')).not.toContain('SECRET-old');
    },
  );

  describe('a copy that the scanner does not see', () => {
    /** The findings that have `key=` on their line; `read` gives the text of a finding's file. */
    const onlyKeyed = (found: Finding[], read: (f: Finding) => string): Finding[] =>
      found.filter((f) => read(f).split('\n')[f.StartLine - 1].includes('key='));

    const keyedVerdict = (): LeakVerdict => {
      git('add', '-A');
      const read = (f: Finding): string => readFileSync(join(repo, f.File), 'utf8');
      const findings = onlyKeyed(scanVerdict().findings, read).map((f) => {
        const line = `${f.File}\0${f.RuleID}\0${read(f).split('\n')[f.StartLine - 1]}\n`;
        return { ...f, TextHash: createHash('sha256').update(line).digest('hex') };
      });
      return verdictOf(findings);
    };

    /** The match has the key in it, so a bare value is not replaced. */
    const keyedScan: ScanFn = (path) =>
      onlyKeyed(scan(path), () => readFileSync(path, 'utf8')).map((f) => ({
        ...f,
        Match: `key=${f.Match}`,
      }));

    /** Recover from a leak with Redact: in the menu, or with `--redact-all`. */
    async function redactAndPush(redactAll: boolean): Promise<void> {
      const { resolveLeakFindings } = await import('./recovery.ts');
      await resolveLeakFindings(keyedVerdict(), 'ts-1', map, {
        isTTYCheck: () => true,
        makePrompt: () => () => Promise.resolve('r'),
        printLegend: () => undefined,
        redactAll,
        nowMs: () => Date.now() + 3_600_000,
        scan: keyedScan,
        scanVerdict: keyedVerdict,
      });
    }

    it.each([
      ['skill', false, 'then push again'],
      ['skill', true, 'then push again'],
      ['memory note', false, 'then run nomad push --full-scan'],
      ['session', true, 'then run nomad push --full-scan'],
    ])(
      'changes nothing for a %s, however often it is tried (all: %s)',
      async (kind, redactAll, then) => {
        const [local] = putKind(kind, `key=${SECRET}\nwas ${SECRET} ok\n`);
        for (let run = 1; run <= 2; run++) {
          const stopped = await redactAndPush(redactAll).catch((err: unknown) => err);
          expect(stopped).toMatchObject({ code: EXIT.LEAK_BLOCKED });
          const { message } = stopped as Error;
          expect(message).toMatch(/^nothing was redacted or pushed: /);
          expect(message).toContain(`${local}  line 2 [fake-rule]`);
          expect(message).toContain(`Remove them there yourself, ${then}.`);
          expect(message.includes('5 minutes')).toBe(then.includes('--full-scan'));
          expect(message).not.toContain(SECRET);
          expect(message).not.toContain('Also,');
          expect(readFileSync(local, 'utf8')).toBe(`key=${SECRET}\nwas ${SECRET} ok\n`);
        }
        expect(keyedVerdict().leak).toBe(true);
      },
    );

    /** Put the session with the only reported secret, and answer the menu with `keys` twice. */
    async function expectHeld(keys: string, named: string, opts: RecoveryDeps = {}): Promise<void> {
      for (let run = 1; run <= 2; run++) {
        const stopped = await stopAfterRedact([...keys], {
          nowMs: () => Date.now() + 3_600_000,
          scanVerdict: keyedVerdict,
          ...opts,
        });
        expect(stopped).toMatchObject({ code: EXIT.LEAK_BLOCKED });
        expect((stopped as Error).message).toContain(named);
        expect((stopped as Error).message).not.toMatch(/SECRET-/);
      }
    }

    it('also looks in a session that is dropped in the same round', async () => {
      const [note] = putKind('skill', `key=${SECRET}\n`);
      const [session] = putKind('session', `key=SECRET-two\nwas ${SECRET}\n`);
      git('add', '-A');
      // Findings are asked about in the order of their files: the session first.
      await expectHeld('dr', `${session}  line 2 [fake-rule]`);
      expect(readFileSync(note, 'utf8')).toBe(`key=${SECRET}\n`);
      expect(readFileSync(join(repo, 'shared/projects/p/sid1.jsonl'), 'utf8')).toContain('two');
    });

    /** `keyedScan` with the fingerprints gitleaks gives, which start with the path in the sync repo. */
    const scanAsPushed: ScanFn = (path, opts) => {
      const name = String(opts?.stagedRel).replaceAll('\\', '/');
      return (keyedScan(path) ?? []).map((f) => ({
        ...f,
        Fingerprint: `${name}:${f.RuleID}:${f.StartLine}`,
      }));
    };

    it('is not stopped by a copy that stays here with its secret, in a dropped session', async () => {
      const [session, staged] = putKind(
        'session',
        `key=SECRET-two\nkey=${SECRET}\nwas ${SECRET}\n`,
      );
      git('add', '-A');
      expect(await stopAfterRedact(['d', 'r'], { scan: scanAsPushed })).toMatchObject({
        leak: false,
      });
      expect(existsSync(staged)).toBe(false);
      expect(readFileSync(session, 'utf8')).toContain(SECRET);
    });

    it.each([
      ['the session is redacted before it is dropped', 'rd', `key=${SECRET}\nkey=SECRET-two\n`, ''],
      ['the copy is in another file', 'dr', `key=SECRET-two\nkey=${SECRET}\n`, 'was '],
      ['the secret is also redacted elsewhere', 'drr', `key=SECRET-two\nkey=${SECRET}\n`, 'key='],
    ])('is still stopped when %s', async (_name, keys, text, skill) => {
      const isElsewhere = skill === 'was ';
      const [session] = putKind('session', isElsewhere ? text : `${text}was ${SECRET}\n`);
      const [other] = putKind('skill', skill === '' ? 'clean\n' : `${skill}${SECRET}\n`);
      git('add', '-A');
      const named = isElsewhere ? `${other}  line 1` : `${session}  line 3`;
      await expectHeld(keys, named, { scan: scanAsPushed });
    });

    it('is stopped by a copy in an unsent commit of a dropped session', async () => {
      const text = `key=SECRET-two\nkey=${SECRET}\n`;
      putKind('session', `${text}was ${SECRET}\n`);
      git('add', '-A');
      git('-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'x');
      putKind('session', text);
      await expectHeld('dr', 'line 3 [fake-rule], in a commit that was not sent yet', {
        scan: scanAsPushed,
      });
    });

    it.each(['a folder', 'nothing', 'a link'])(
      'looks in the sync repo when there is %s in place of the file here',
      async (what) => {
        putKind('session', `key=${SECRET}\n`);
        const [local, staged] = putKind('skill', `was ${SECRET}\n`);
        rmSync(local);
        if (what === 'a folder') mkdirSync(local);
        if (what === 'a link') {
          if (!isPosix) return;
          symlinkSync(put(join(root, 'elsewhere'), 'x'), local);
        }
        await expectHeld('r', `${staged}  line 1 [fake-rule]`);
      },
    );

    it.skipIf(!hasModes)('changes nothing when a file here cannot be read', async () => {
      const [session] = putKind('session', `key=${SECRET}\n`);
      const [skill] = putKind('skill', 'clean\n');
      chmodSync(skill, 0);
      const stopped = await stopAfterRedact(['r'], {
        nowMs: () => Date.now() + 3_600_000,
        scanVerdict: keyedVerdict,
      });
      expect((stopped as Error).message).toMatch(/could not check the files.*EACCES.*SKILL\.md/);
      expect(readFileSync(session, 'utf8')).toBe(`key=${SECRET}\n`);
    });

    it.each(['only in the sync repo', 'only here'])(
      'looks in both versions of a file that differs, with the copy %s',
      async (where) => {
        const [local, staged] = putKind('skill', `key=${SECRET}\n`);
        const path = where === 'only here' ? local : staged;
        writeFileSync(path, `key=${SECRET}\nx${Buffer.from(SECRET).toString('hex')}\n`);
        await expectHeld('r', `${path}  line 2 [fake-rule] in hex`);
        expect(readFileSync(local, 'utf8')).toContain(SECRET);
        expect(readFileSync(staged, 'utf8')).toContain(SECRET);
      },
    );

    it('looks in a file of the session that this push leaves out', async () => {
      const [output, staged] = putOutput(`key=SECRET-two\nwas SECRET-two\n`);
      rmSync(staged);
      const [session] = putKind('session', `key=${SECRET}\n`);
      await expectHeld('r', `${output}  line 2 [fake-rule]`);
      expect(readFileSync(session, 'utf8')).toBe(`key=${SECRET}\n`);
    });

    it('is not stopped by a copy of a secret that is allowed in the same round', async () => {
      const [session] = putKind('session', `key=${SECRET}\nwas ${SECRET}\n`);
      const [skill] = putKind('skill', 'key=SECRET-two\n');
      expect(await stopAfterRedact(['a', 'r'])).toMatchObject({ leak: false });
      expect(readFileSync(session, 'utf8')).toBe(`key=${SECRET}\nwas ${SECRET}\n`);
      expect(readFileSync(skill, 'utf8')).toBe('key=[REDACTED:fake-rule]\n');
    });

    it('names one in a commit that was not sent by the file on this machine', async () => {
      const [skill, staged] = putKind('skill', `was ${SECRET}\n`);
      git('add', '-A');
      git('-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'x');
      for (const path of [skill, staged]) writeFileSync(path, 'clean\n');
      putKind('session', `key=${SECRET}\n`);
      await expectHeld('r', `${skill}  line 1 [fake-rule], in a commit that was not sent yet`);
    });

    it('can redact a secret in one file and allow it where it is seen in another', async () => {
      const [session] = putKind('session', `key=${SECRET}\n`);
      const [skill] = putKind('skill', `key=${SECRET}\n`);
      expect(await stopAfterRedact(['a', 'r'])).toMatchObject({ leak: false });
      expect(readFileSync(session, 'utf8')).toBe(`key=${SECRET}\n`);
      expect(readFileSync(skill, 'utf8')).toBe('key=[REDACTED:fake-rule]\n');
    });

    it('changes nothing when it cannot read a file of the push', async () => {
      const [local] = putKind('skill', `key=${SECRET}\n`);
      const other = put(join(repo, 'hosts/h.json'), '{}');
      // The file goes while the first one is scanned.
      const scan: ScanFn = (path) => {
        rmSync(other, { force: true });
        return keyedScan(path);
      };
      const stopped = await stopAfterRedact(['r'], { scan });
      expect((stopped as Error).message).toMatch(
        /nomad could not check the files.*: .*ENOENT.*h\.json.*\. Try again$/,
      );
      expect(readFileSync(local, 'utf8')).toBe(`key=${SECRET}\n`);
    });

    it('does not repeat an error that is not about a file', async () => {
      putKind('skill', `key=${SECRET}\n`);
      const scan: ScanFn = () => {
        throw new Error(SECRET);
      };
      const stopped = await stopAfterRedact(['r'], { scan });
      expect((stopped as Error).message).toMatch(/other copies of the secrets\. Try again$/);
    });

    it('says so when gitleaks cannot scan a file with a copy', async () => {
      const [local] = putKind('skill', `key=${SECRET}\n`);
      put(join(repo, 'hosts/h.json'), JSON.stringify(SECRET));
      const scan: ScanFn = (path) => (path.endsWith('h.json') ? null : keyedScan(path));
      const stopped = await stopAfterRedact(['r'], { scan });
      expect((stopped as Error).message).toMatch(/^gitleaks could not scan .*h\.json/);
      expect(readFileSync(local, 'utf8')).toBe(`key=${SECRET}\n`);
    });

    it('does not check anything when nothing is to be redacted', async () => {
      const { assertNoHiddenCopies } = await import('./hidden.ts');
      vi.stubEnv('NOMAD_REPO', join(root, 'none'));
      expect(() => assertNoHiddenCopies([], [], map, keyedScan)).not.toThrow();
      const found = scanText(SECRET, 'shared/skills/s/SKILL.md');
      expect(() => assertNoHiddenCopies(found, found, map, keyedScan)).toThrow('could not check');
    });

    it('passes on why the scan cannot run', async () => {
      const { NomadFatal } = await import('../../../core/utils.ts');
      putKind('skill', `key=${SECRET}\n`);
      const reason = new NomadFatal('bad overlay');
      const scan: ScanFn = () => {
        throw reason;
      };
      expect(await stopAfterRedact(['r'], { scan })).toBe(reason);
    });

    it('leaves a session that is not on this machine to Redact, which refuses it', async () => {
      const [local] = putKind('session', `key=${SECRET}\n`);
      git('add', '-A');
      rmSync(local);
      const stopped = await stopAfterRedact(['r', 's'], { scanVerdict: keyedVerdict });
      expect((stopped as Error).message).toMatch(/^gitleaks detected secrets/);
    });

    it('does not stop the push when there is none', async () => {
      putKind('skill', `key=${SECRET}\n`);
      await expect(redactAndPush(true)).resolves.toBeUndefined();
    });

    it('looks for it in the other files of the push', async () => {
      putKind('skill', `key=${SECRET}\n`);
      const other = put(join(repo, 'hosts/h.json'), SECRET);
      await expect(redactAndPush(true)).rejects.toThrow(`${other}  line 1 [fake-rule]`);
    });

    /** Answer the menu with `keys` about the two secrets below; returns what stopped the push. */
    async function stopAfterRedact(keys: string[], opts: RecoveryDeps = {}): Promise<unknown> {
      const { resolveLeakFindings } = await import('./recovery.ts');
      return resolveLeakFindings(keyedVerdict(), 'ts-1', map, {
        isTTYCheck: () => true,
        makePrompt: () => () => Promise.resolve(keys.shift() ?? ''),
        printLegend: () => undefined,
        scan: keyedScan,
        ...opts,
        scanVerdict: (path) => {
          addCopy();
          return (opts.scanVerdict ?? keyedVerdict)(path);
        },
      }).catch((err: unknown) => err);
    }

    const left = `key=${SECRET}\nlater\nkey= ${encoded('SECRET-two')}\n`;
    /** Put a copy in both files after they were redacted, as another program could. */
    function addCopy(): void {
      const local = join(root, '.claude/skills/s/SKILL.md');
      const text = existsSync(local) ? readFileSync(local, 'utf8') : '';
      if (text.includes('later')) putKind('skill', text.replace('later', `was ${SECRET} ok`));
    }

    it.each([
      ['Skip', false],
      ['a leak that is left', true],
    ])('names it when the push stops for %s', async (_name, redactAll) => {
      const [local] = putKind('skill', left);
      const stopped = await stopAfterRedact(['r', 'r', 's'], { redactAll });
      expect(stopped).toMatchObject({ code: EXIT.LEAK_BLOCKED });
      const { message } = stopped as Error;
      expect(message).toMatch(/^gitleaks detected secrets in 1 location/);
      expect(message).toContain('After recovery, run nomad push again.');
      expect(message).toContain(`${local}  line 2 [fake-rule]`);
      expect(message).toContain('The next push sends any copy that gitleaks does not see');
      expect(message).not.toMatch(/SECRET-/);
    });

    it('names it when the scan after Redact fails', async () => {
      const [local] = putKind('skill', left);
      const crashed: LeakVerdict = { leak: true, verdictRow: '', recovery: 'crash', findings: [] };
      const stopped = await stopAfterRedact(['r', 'r'], { scanVerdict: () => crashed });
      expect((stopped as Error).message).toMatch(/^crash\n/);
      expect((stopped as Error).message).toContain(`${local}  line 2 [fake-rule]`);
    });

    it('names it when an unexpected error ends the push, and passes the error on', async () => {
      const [local] = putKind('skill', left);
      const bug = new TypeError('bug');
      const scanVerdict = (): LeakVerdict => {
        throw bug;
      };
      expect(await stopAfterRedact(['r', 'r'], { scanVerdict })).toBe(bug);
      expect(printed.join('\n')).toContain(`${local}  line 2 [fake-rule]`);
    });

    it('says so when it cannot check, and keeps the reason the push stopped', async () => {
      const { withCopies } = await import('./copies-left.ts');
      const { NomadFatal } = await import('../../../core/utils.ts');
      const reason = new NomadFatal('leak', { code: EXIT.LEAK_BLOCKED });
      const err = withCopies(reason, join(root, 'none'), map, scanText(SECRET, 'x'));
      expect(err).toMatchObject({ code: EXIT.LEAK_BLOCKED });
      expect((err as Error).message).toMatch(/^leak\n\n.*nomad could not check the files/);
    });

    it('looks at what git stores, also when the file on disk is encoded in another way', async () => {
      put(join(repo, '.git/info/attributes'), '*.u16 text working-tree-encoding=UTF-16LE\n');
      putKind('skill', `key=${SECRET}\n`);
      const other = put(join(repo, 'shared/a.u16'), Buffer.from(`\nwas ${SECRET}\n`, 'utf16le'));
      await expect(redactAndPush(true)).rejects.toThrow(`${other}  line 2 [fake-rule]`);
    });

    it.runIf(isPosix)('looks at a file whose name git reads back as two lines', async () => {
      putKind('skill', `key=${SECRET}\n`);
      put(join(repo, 'shared/a\nb.md'), `was ${SECRET}\n`);
      await expect(redactAndPush(true)).rejects.toThrow(
        String.raw`a\u000ab.md  line 1 [fake-rule]`,
      );
    });

    it('stops when git cannot read a staged file', async () => {
      putKind('skill', `key=${SECRET}\n`);
      git('add', '-A');
      const blob = execFileSync('git', ['rev-parse', ':path-map.json'], { cwd: repo }).toString();
      const { assertNoCopies } = await import('./copies-left.ts');
      rmSync(join(repo, '.git/objects', blob.slice(0, 2)), { recursive: true });
      const check = (): void => assertNoCopies(repo, map, scanText(SECRET, 'x'));
      expect(check).toThrow('nomad could not check the files');
    });

    it('names the one in the sync repo when this machine has a folder in its place', async () => {
      putKind('skill', `key=${SECRET}\n`);
      const [local, staged] = putBoth('.planning/n.md', '', `was ${SECRET}\n`);
      rmSync(local);
      mkdirSync(local);
      await expect(redactAndPush(true)).rejects.toThrow(`${staged}  line 1 [fake-rule]`);
    });

    it.each([
      ['the file of this machine, with its own line', `a\nb\nwas ${SECRET}\n`, 3],
      ['the one in the sync repo when only that has it', 'mine\n', 1],
    ])('for two copies that differ, names %s', async (_name, mine, line) => {
      putKind('skill', `key=${SECRET}\n`);
      const [local, staged] = putBoth('.planning/n.md', mine, `was ${SECRET}\n`);
      const stopped = await redactAndPush(true).catch((err: unknown) => err);
      const { message } = stopped as Error;
      const [named, other] = line === 3 ? [local, staged] : [staged, local];
      expect(message).toContain(`${named}  line ${line} [fake-rule]`);
      expect(message).not.toContain(other);
    });

    describe('that turned up after the Redact', () => {
      /** What stops the push for a copy in the staged files. */
      const checkStaged = async (): Promise<() => void> => {
        git('add', '-A');
        const { assertNoCopies } = await import('./copies-left.ts');
        return () => assertNoCopies(repo, map, scanText(SECRET, 'x'));
      };

      it.runIf(isPosix)('is found in a file whose name git reads back as two lines', async () => {
        put(join(repo, 'shared/a\nb.md'), `was ${SECRET}\n`);
        expect(await checkStaged()).toThrow(String.raw`a\u000ab.md  line 1 [fake-rule]`);
      });

      it.each([
        ['here, at its own line', `a\nb\nwas ${SECRET}\n`, 3],
        ['in the sync repo when only that has it', 'mine\n', 1],
        ['in the sync repo when a folder is in its place here', null, 1],
      ])('is named %s', async (_name, mine, line) => {
        const [local, staged] = putBoth('.planning/n.md', mine ?? '', `was ${SECRET}\n`);
        if (mine === null) {
          rmSync(local);
          mkdirSync(local);
        }
        const named = line === 3 ? local : staged;
        expect(await checkStaged()).toThrow(`still here:\n  ${named}  line ${line} [fake-rule]\n`);
      });
    });

    it('passes on that a scan failed', async () => {
      const { notingScan } = await import('./copies-left.ts');
      expect(notingScan(() => null, new Map())('x')).toBeNull();
    });

    it('looks for a commit hash only when another rule reports it too', async () => {
      const { assertNoCopies, notingScan } = await import('./copies-left.ts');
      const hash = '0123456789abcdef'.repeat(3).slice(0, 40);
      put(join(repo, 'shared/a.md'), `was ${hash}\n`);
      git('add', '-A');
      const check = (...rules: string[]): void => {
        const values = new Map<string, Finding>();
        const [found] = scanText(SECRET, 'x');
        const all = rules.map((RuleID) => ({ ...found, RuleID, Match: hash, Secret: hash }));
        notingScan(() => all, values)('x');
        assertNoCopies(repo, map, [...values.values()]);
      };
      expect(() => check('sourcegraph-access-token')).not.toThrow();
      expect(() => check('generic-api-key', 'sourcegraph-access-token')).toThrow(
        'line 1 [generic-api-key]',
      );
    });

    it.each(['session', 'skill', 'project file'])(
      'replaces every copy of a possible commit hash in both copies of a %s',
      async (kind) => {
        const { resolveLeakFindings } = await import('./recovery.ts');
        const hash = '0123456789abcdef'.repeat(3).slice(0, 40);
        const [local, staged] = putKind(kind, `"${hash}"\n?access=${hash}&page=2\n`);
        const file = relative(repo, staged).replaceAll('\\', '/');
        // As gitleaks does: only a value with a quote after it, which is part of the match.
        const scanHash = (path: string): Finding[] =>
          (readFileSync(path, 'utf8').includes(`${hash}"`) ? scanText(SECRET, file) : []).map(
            (f) => ({ ...f, RuleID: 'sourcegraph-access-token', Match: `${hash}"`, Secret: hash }),
          );
        const verdict = (): LeakVerdict => {
          git('add', '-A');
          const findings = scanHash(staged);
          return { leak: findings.length > 0, verdictRow: '', recovery: 'leak', findings };
        };

        await resolveLeakFindings(verdict(), 'ts-1', map, {
          redactAll: true,
          nowMs: () => Date.now() + 3_600_000,
          scan: scanHash,
          scanVerdict: verdict,
        });

        const token = '[REDACTED:sourcegraph-access-token]';
        for (const path of [local, staged]) {
          expect(readFileSync(path, 'utf8')).toBe(`"${token}"\n?access=${token}&page=2\n`);
        }
      },
    );

    it('stops when git cannot list the files', async () => {
      const { assertNoCopies } = await import('./copies-left.ts');
      const check = (): void => assertNoCopies(join(root, 'none'), map, scanText(SECRET, 'x'));
      expect(check).toThrow('nomad could not check the files');
    });
  });

  it.each(['session', 'project file', 'skill'])(
    'tells the user to edit their own %s when an encoded secret is left in both copies',
    async (kind) => {
      const [local, staged] = putKind(kind, `mine ${encoded('SECRET-two')}\n`);
      writeFileSync(staged, `theirs ${encoded('SECRET-two')}\n`);
      await recover(['r', 's']).catch(() => undefined);
      const said = printed.join('\n');
      expect(said).toContain(`Edit ${local} yourself`);
      expect(said).not.toContain(`Edit ${staged}`);
      expect(said).not.toContain(`, ${staged}`);
    },
  );

  it.each(['session', 'skill'])(
    'names the copy in the sync repo when only that %s has an encoded secret left',
    async (kind) => {
      const [, staged] = putKind(kind, `mine ${SECRET}\n`);
      writeFileSync(staged, `theirs ${encoded('SECRET-two')}\n`);
      await recover(['r', 's']).catch(() => undefined);
      expect(printed.join('\n')).toContain(`Edit ${staged} yourself`);
    },
  );

  it('redacts both copies of a session, and notes the change to the staged one if git can tell', async () => {
    const { applyRedact } = await import('./redact.ts');
    const file = 'shared/projects/p/sid1.jsonl';
    for (const hasGit of [true, false]) {
      const [local, staged] = putKind('session', `x ${SECRET}\n`);
      const rewrites: Rewrites = new Map();
      if (!hasGit) vi.stubEnv('PATH', '');
      const later = (): number => Date.now() + 3_600_000;
      expect(applyRedact(scanText(SECRET, file)[0], 'ts-1', map, later, scan, rewrites)).toBe(true);
      expect(readFileSync(staged, 'utf8')).toBe('x [REDACTED:fake-rule]\n');
      expect(rewrites.get(local)?.staged !== undefined).toBe(hasGit);
    }
  });

  it.runIf(isPosix).each([false, true])(
    'leaves a session alone whose transcript is a link (all: %s)',
    async (redactAll) => {
      const [output] = putOutput(SECRET);
      const main = join(root, '.claude/projects', encodePath(proj), 'sid1.jsonl');
      const real = put(join(root, 'real.jsonl'), `old ${SECRET}`);
      rmSync(main);
      symlinkSync(real, main);
      const stopped = await recover(['r'], redactAll).catch((err: unknown) => err);
      expect(stopped).toBeInstanceOf(Error);
      expect(`${(stopped as Error).message}\n${printed.join('\n')}`).toContain(`${main} is a link`);
      expect(readFileSync(real, 'utf8')).toBe(`old ${SECRET}`);
      expect(readFileSync(output, 'utf8')).toBe(SECRET);
      expect(backups()).toEqual([]);
    },
  );

  it.each(files)('asks once more about an encoded secret left in a %s, then ends', async (kind) => {
    const [, staged] = putKind(kind, `ok ${SECRET}\n${encoded('SECRET-two')}\n`);
    git('add', '-A');
    const asked = await recover(['a', 'r', 'a']);
    expect(asked).toHaveLength(3);
    expect(readFileSync(staged, 'utf8')).toBe(
      `[ok]\n${encoded('SECRET-two')}\n`.replace('[ok]', 'ok [REDACTED:fake-rule]'),
    );
    expect(ignored()).toEqual([expect.stringMatching(/:fake-rule:2$/)]);
  });

  it.each([false, true])(
    'keeps lines in place under a redacted key, so an older allow entry still fits (all: %s)',
    async (redactAll) => {
      const [local] = putBoth('.planning/n.md', `BEGIN\r\nx\r\nEND\r\nSECRET-two\nok ${SECRET}\n`);
      put(join(repo, '.gitleaksignore'), 'shared/extras/p/.planning/n.md:fake-rule:5\n');
      await recover(['r', 'r'], redactAll);
      expect(readFileSync(local, 'utf8')).toBe(
        `[REDACTED:fake-key]\r\n\r\n\r\n[REDACTED:fake-rule]\nok ${SECRET}\n`,
      );
      expect(printed.join('\n')).toContain(`redacted 2 secrets in ${local}`);
    },
  );

  it('says that a file was changed when only some of its secrets could be removed', async () => {
    const [local] = putBoth('.planning/n.md', `${SECRET}\n${encoded('SECRET-two')}\n`);
    await expect(recover(['r', 'r', 's'])).rejects.toMatchObject({ code: EXIT.LEAK_BLOCKED });
    expect(readFileSync(local, 'utf8')).toBe(`[REDACTED:fake-rule]\n${encoded('SECRET-two')}\n`);
    const saved = join(root, '.cache/claude-nomad/backup/ts-1/extras');
    expect(printed.join('\n')).toContain(`The file was changed; the original is in ${saved}. Edit`);
  });

  it.runIf(hasModes)('does not offer Redact for a read-only project file', async () => {
    // Push copies the mode too, so the staged copy is read-only as well.
    for (const path of putBoth('.planning/n.md', SECRET)) chmodSync(path, 0o444);
    expect(await askBlocked()).toContain('is missing or cannot be changed');
  });

  it.runIf(hasModes).each(['file', 'folder'])(
    'changes no copy when the %s in the sync repo is read-only',
    async (what) => {
      const [local, staged] = putBoth('.planning/n.md', `mine ${SECRET}`, SECRET);
      const locked = what === 'file' ? staged : dirname(staged);
      chmodSync(locked, 0o555);
      try {
        const question = await askBlocked();
        expect(question).toContain('the copy in the sync repo is read-only');
        expect(question).toContain(local);
      } finally {
        chmodSync(locked, 0o755);
      }
      expect(readFileSync(local, 'utf8')).toBe(`mine ${SECRET}`);
    },
  );

  it.runIf(hasModes)('names the project file when its folder cannot be opened', async () => {
    const [local] = putBoth('.planning/n.md', SECRET);
    chmodSync(dirname(local), 0);
    try {
      expect(await askBlocked()).toContain(`Remove the secret from ${local} yourself`);
    } finally {
      chmodSync(dirname(local), 0o755);
    }
  });

  it.runIf(hasModes).each(['skill', 'memory note'])(
    'does not offer Redact for a read-only %s, and --redact-all then changes nothing',
    async (kind) => {
      for (const path of putKind(kind, SECRET)) chmodSync(path, 0o444);
      const question = await askBlocked();
      expect(question).toContain('the file on this machine is missing or cannot be changed');
      const [plan] = putBoth('.planning/n.md', SECRET);
      await expect(recover([], true)).rejects.toThrow(/no changes were made/);
      expect(readFileSync(plan, 'utf8')).toBe(SECRET);
    },
  );

  it.each(files)('says that an edit to a %s made at the menu was not sent', async (kind) => {
    const [local, staged] = putKind(kind, `k ${SECRET}\n`);
    git('add', '-A');
    await editWhileAsked(local, (text) => `${text}later\n`, ['r']);
    expect(readFileSync(staged, 'utf8')).toBe('k [REDACTED:fake-rule]\n');
    expect(printed.join('\n')).toContain(
      `your version of ${local} differs from the one in this push`,
    );
  });

  it('says nothing about it when both copies are the same after the Redact', async () => {
    const [local] = putBoth('.planning/n.md', 'k [REDACTED:fake-rule]', `k ${SECRET}`);
    await recover(['r']);
    expect(printed.join('\n')).not.toContain(local);
  });

  it('writes the Allow of a session in use, and asks again only about what it did not redact', async () => {
    putKind('session', `ok ${SECRET}\nreal SECRET-two\n`);
    git('add', '-A');
    const { dispatchActions } = await import('./actions.ts');
    const { findings } = scanVerdict();
    const actions = new Map<string, FindingAction>(
      findings.map((f) => [findingKey(f), f.StartLine === 1 ? 'allow' : 'redact']),
    );
    dispatchActions(findings, actions, { ts: 'ts-1', map, nowMs: Date.now, repo, scan });
    expect(printed.join('\n')).toContain('looks active');
    expect(ignored()).toEqual(['shared/projects/p/sid1.jsonl:fake-rule:1']);
    expect(scanVerdict().findings.map((f) => f.StartLine)).toEqual([2]);
  });

  it('writes no Allow for a session that a failed Redact changed in the sync repo', async () => {
    const [local] = putKind('session', `ok ${SECRET}\nreal SECRET-two\n${encoded('SECRET-x')}\n`);
    git('add', '-A');
    await expect(recover(['a', 'r', 'r', 's'])).rejects.toMatchObject({ code: EXIT.LEAK_BLOCKED });
    expect(readFileSync(local, 'utf8')).toContain('ok [REDACTED:fake-rule]');
    expect(printed.join('\n')).toContain('could not remove every secret from session sid1');
    expect(ignored()).toEqual([]);
  });

  it('is not done while the project file still has a secret, though the staged copy is clean', async () => {
    putBoth('.planning/n.md', encoded('SECRET-two'), SECRET);
    const { applyExtraRedact } = await import('./extras.ts');
    const [finding] = scanText(SECRET, 'shared/extras/p/.planning/n.md');
    expect(applyExtraRedact(finding, 'ts-1', map, scan)).toBe(false);
  });

  it('is not done when the second scan fails', async () => {
    putKind('skill', `${SECRET} ${encoded('SECRET-two')}`);
    const { applySkillRedact } = await import('./skills.ts');
    const [finding] = scanText(SECRET, 'shared/skills/s/SKILL.md');
    const scans: ScanFn[] = [scan];
    const once: ScanFn = (path) => scans.shift()?.(path) ?? null;
    expect(applySkillRedact(finding, 'ts-1', once)).toBe(false);
    expect(printed.join('\n')).toContain('could not remove every secret from s/SKILL.md');
  });

  it('says where the original is when the staged copy could not be written', async () => {
    const [local, staged] = putKind('skill', SECRET);
    const { applySkillRedact } = await import('./skills.ts');
    const finding = scanText(SECRET, 'shared/skills/s/SKILL.md')[0];
    const swapThenScan = (path: string): Finding[] => {
      rmSync(staged);
      mkdirSync(staged);
      return scan(path);
    };
    expect(applySkillRedact(finding, 'ts-1', swapThenScan)).toBe(false);
    expect(readFileSync(local, 'utf8')).toBe('[REDACTED:fake-rule]');
    const saved = join(root, '.cache/claude-nomad/backup/ts-1');
    expect(printed.join('\n')).toContain(`The file was changed; the original is in ${saved}.`);
  });

  it('changes nothing when the original cannot be saved', async () => {
    const [local] = putBoth('.planning/n.md', SECRET);
    put(join(root, '.cache/claude-nomad/backup/ts-1'), 'a file in the way');
    await expect(recover(['r'])).rejects.toThrow(/could not back up/);
    expect(readFileSync(local, 'utf8')).toBe(SECRET);
  });

  it.runIf(isPosix)('redacts a file with a backslash in its name', async () => {
    const [local] = putBoth(String.raw`.planning/b\s.md`, SECRET);
    const { applyExtraRedact } = await import('./extras.ts');
    const file = String.raw`shared/extras/p/.planning/b\s.md`;
    expect(applyExtraRedact(scanText(SECRET, file)[0], 'ts-1', map, scan)).toBe(true);
    expect(readFileSync(local, 'utf8')).toBe('[REDACTED:fake-rule]');
  });

  it.runIf(hasModes).each(['file', 'folder'])(
    'leaves a skill as it is when the staged %s is read-only',
    async (what) => {
      const [local, staged] = putKind('skill', SECRET);
      const locked = what === 'file' ? staged : dirname(staged);
      chmodSync(locked, 0o555);
      const { applySkillRedact } = await import('./skills.ts');
      const finding = scanText(SECRET, 'shared/skills/s/SKILL.md')[0];
      try {
        expect(applySkillRedact(finding, 'ts-1', scan)).toBe(false);
      } finally {
        chmodSync(locked, 0o755);
      }
      expect(readFileSync(local, 'utf8')).toBe(SECRET);
    },
  );

  it('does not call an unchanged file redacted, whatever the second scan finds', async () => {
    const [local] = putKind('skill', SECRET);
    const { applySkillRedact } = await import('./skills.ts');
    const [finding] = scanText(SECRET, 'shared/skills/s/SKILL.md');
    const results = [[{ ...finding, Match: 'not-there', Secret: 'not-there' }], []];
    expect(applySkillRedact(finding, 'ts-1', () => results.shift() ?? null)).toBe(false);
    expect(readFileSync(local, 'utf8')).toBe(SECRET);
  });

  it('is done when an encoded secret went with the text around it', async () => {
    const blob = encoded(SECRET);
    const [local] = putBoth('.planning/n.md', `ok clean\n${blob}\n`);
    const { applyExtraRedact } = await import('./extras.ts');
    // The value is found decoded, and the encoded text is a finding of its own.
    const both = (path: string): Finding[] => {
      const found = scan(path);
      const line2 = found.filter((f) => f.StartLine === 2);
      return [...found, ...line2.map((f) => ({ ...f, RuleID: 'blob', Match: blob, Secret: blob }))];
    };
    const [finding] = scanText(SECRET, 'shared/extras/p/.planning/n.md');
    // Something else that only the second scan finds is for the push to ask about.
    const other = [{ ...finding, Match: 'other', Secret: 'other' }];
    const scans = [both, () => other];
    const inTurn: ScanFn = (path) => (scans.shift() ?? scan)(path);
    expect(applyExtraRedact(finding, 'ts-1', map, inTurn)).toBe(true);
    expect(readFileSync(local, 'utf8')).toBe('ok clean\n[REDACTED:blob]\n');
  });

  it('locates a secret and writes a rule name that are not ASCII', async () => {
    const [local] = putBoth('.planning/n.md', 'é BEGIN é END é');
    const { applyExtraRedact } = await import('./extras.ts');
    const [finding] = scanText('BEGIN é END', 'shared/extras/p/.planning/n.md');
    const named = (path: string): Finding[] =>
      scan(path).map((f) => ({ ...f, RuleID: 'clé', Secret: 'é END' }));
    expect(applyExtraRedact(finding, 'ts-1', map, named)).toBe(true);
    expect(readFileSync(local, 'utf8')).toBe('é BEGIN [REDACTED:clé] é');
  });

  it('escapes a file name in the note and in the --redact-all refusal', async () => {
    const { redactBlocker } = await import('./by-hand.ts');
    const { redactAllFindings } = await import('./redact-all.ts');
    const [finding] = scanText(SECRET, 'hosts/a\u001bb.json');
    const shown = String.raw`hosts/a\u001bb.json: nomad does not`;
    expect(redactBlocker(finding, map)).not.toContain('\u001b');
    expect(() => redactAllFindings([finding], 'ts-1', map, Date.now, scan)).toThrow(shown);
    const [note] = scanText(SECRET, 'shared/projects/p/memory/\u001b[31mx.md');
    const red = String.raw`p/memory/\u001b[31mx.md: local file not found`;
    expect(() => redactAllFindings([note], 'ts-1', map, Date.now, scan)).toThrow(red);
  });

  /** Answer for a file with an allowed secret on line 1, which `edit` changes before the answer. */
  async function editWhileAsked(
    path: string,
    edit: (text: string) => string,
    keys = ['a', 'r'],
  ): Promise<void> {
    let isEdited = false;
    const { resolveLeakFindings } = await import('./recovery.ts');
    const run = resolveLeakFindings(scanVerdict(), 'ts-1', map, {
      isTTYCheck: () => true,
      makePrompt: () => () => {
        if (!isEdited) writeFileSync(path, edit(readFileSync(path, 'utf8')));
        isEdited = true;
        return Promise.resolve(keys.shift() ?? '');
      },
      printLegend: () => undefined,
      scan: scanLikeRepo,
      scanVerdict,
    });
    await run.catch((err: unknown) => {
      expect(err).toMatchObject({ code: EXIT.LEAK_BLOCKED });
    });
  }

  /** The line edits that put a secret nobody was asked about where another one was allowed. */
  const edits: [string, (text: string) => string][] = [
    ['another secret in its place', (text) => text.replace(SECRET, 'SECRET-new')],
    ['a second secret', (text) => text.replace(SECRET, `${SECRET} SECRET-new`)],
    ['a second, encoded one', (text) => text.replace(SECRET, `${SECRET} ${encoded('SECRET-new')}`)],
  ];

  it.each(files.flatMap((kind) => edits.map(([what, edit]) => [kind, what, edit] as const)))(
    'sends no new secret when the allowed line of a %s gets %s before the answer',
    async (kind, _what, edit) => {
      const [local, staged] = putKind(kind, `ok ${SECRET}\nreal SECRET-real\n`);
      git('add', '-A');
      await editWhileAsked(local, edit);
      expect(readFileSync(staged, 'utf8')).toBe(
        'ok [REDACTED:fake-rule]\nreal [REDACTED:fake-rule]\n',
      );
      expect(readFileSync(local, 'utf8')).not.toMatch(/SECRET-/);
      expect(ignored()).toEqual([]);
    },
  );

  it.each([...files, 'shared file'])(
    'writes no allow entry when the staged copy of a %s changes before the answer',
    async (kind) => {
      const text = `ok ${SECRET}\n`;
      const staged =
        kind === 'shared file' ? put(join(repo, 'shared/CLAUDE.md'), text) : putKind(kind, text)[1];
      git('add', '-A');
      await editWhileAsked(staged, () => 'ok SECRET-new\n');
      expect(ignored()).toEqual([]);
      expect(printed.join('\n')).toContain('the file has changed since nomad scanned it');
    },
  );

  it('redacts a new secret on the allowed line when the staged copy itself changed', async () => {
    const [, staged] = putKind('skill', `ok ${SECRET}\nreal SECRET-real\n`);
    git('add', '-A');
    await editWhileAsked(staged, (text) => text.replace(SECRET, 'SECRET-new'));
    expect(readFileSync(staged, 'utf8')).toBe(
      'ok [REDACTED:fake-rule]\nreal [REDACTED:fake-rule]\n',
    );
    expect(ignored()).toEqual([]);
  });

  it('is not done while the staged copy still has a secret, though the local file is clean', async () => {
    putBoth('.planning/n.md', 'clean', `old ${encoded(SECRET)}`);
    const { applyExtraRedact } = await import('./extras.ts');
    const [finding] = scanText(SECRET, 'shared/extras/p/.planning/n.md');
    expect(applyExtraRedact(finding, 'ts-1', map, scan)).toBe(false);
  });

  it.each([
    ['fails', () => null],
    ['finds nothing', () => []],
  ])(
    'writes no allow entry when the staged copy changes during a Redact whose scan %s',
    async (_what, result) => {
      const [, staged] = putKind('skill', `ok ${SECRET}\nreal SECRET-real\n`);
      git('add', '-A');
      const { dispatchActions } = await import('./actions.ts');
      const { findings } = scanVerdict();
      const actions = new Map<string, FindingAction>(
        findings.map((f) => [findingKey(f), f.StartLine === 1 ? 'allow' : 'redact']),
      );
      const editThenFail: ScanFn = () => {
        writeFileSync(staged, 'ok SECRET-new\nreal SECRET-real\n');
        return result();
      };
      const opts = { ts: 'ts-1', map, nowMs: Date.now, repo, scan: editThenFail };
      dispatchActions(findings, actions, opts);
      expect(ignored()).toEqual([]);
    },
  );

  it('writes no allow entry for a file that changes while another one is redacted', async () => {
    const [, staged] = putKind('skill', `ok ${SECRET}\n`);
    putBoth('.planning/n.md', SECRET);
    git('add', '-A');
    const { dispatchActions } = await import('./actions.ts');
    const { findings } = scanVerdict();
    const actions = new Map<string, FindingAction>(
      findings.map((f) => [findingKey(f), f.File.includes('skills') ? 'allow' : 'redact']),
    );
    const editThenScan: ScanFn = (path) => {
      writeFileSync(staged, 'ok SECRET-new\n');
      return scan(path);
    };
    const opts = { ts: 'ts-1', map, nowMs: Date.now, repo, scan: editThenScan };
    dispatchActions(findings, actions, opts);
    expect(ignored()).toEqual([]);
  });

  it('rewrites and sends nothing when the file changes during the scan', async () => {
    const [local, staged] = putKind('skill', SECRET);
    const { applySkillRedact } = await import('./skills.ts');
    const scanThenEdit = (path: string): Finding[] => {
      const found = scan(path);
      writeFileSync(local, 'edited SECRET-new');
      return found;
    };
    const [finding] = scanText(SECRET, 'shared/skills/s/SKILL.md');
    expect(applySkillRedact(finding, 'ts-1', scanThenEdit)).toBe(false);
    expect(readFileSync(local, 'utf8')).toBe('edited SECRET-new');
    expect(readFileSync(staged, 'utf8')).toBe(SECRET);
    expect(printed.join('\n')).toContain('it changed while nomad was redacting it');
  });

  it.runIf(isPosix)('does not write a skill through a link in the sync repo', async () => {
    const [, staged] = putKind('skill', SECRET);
    const outside = put(join(root, 'outside.md'), SECRET);
    rmSync(staged);
    symlinkSync(outside, staged);
    const { applySkillRedact } = await import('./skills.ts');
    const [finding] = scanText(SECRET, 'shared/skills/s/SKILL.md');
    expect(applySkillRedact(finding, 'ts-1', scan)).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe(SECRET);
    expect(printed.join('\n')).toContain('the copy in the sync repo is not a regular file');
  });

  it('writes no allow entry when git cannot say what changed', async () => {
    const { noteScanned } = await import('./allow-gate.ts');
    expect(noteScanned(join(root, 'not-a-repo'))()).toBeNull();
  });

  it('writes no allow entry when the staged copy was changed and staged again at the menu', async () => {
    const [, staged] = putBoth('.planning/n.md', `ok ${SECRET}\n`);
    git('add', '-A');
    const editAndStage = (): string => {
      writeFileSync(staged, 'ok SECRET-new\n');
      git('add', '-A');
      return 'ok SECRET-new\n';
    };
    await editWhileAsked(staged, editAndStage);
    expect(ignored()).toEqual([]);
  });

  it.each(['session', 'project file'])(
    'says that a %s still has an encoded copy of a secret it redacted',
    async (kind) => {
      const [local] = putKind(kind, `${SECRET}\n${encoded(SECRET)}\n`);
      await expect(recover(['r', 'r', 's'])).rejects.toMatchObject({ code: EXIT.LEAK_BLOCKED });
      expect(readFileSync(local, 'utf8')).toBe(`[REDACTED:fake-rule]\n${encoded(SECRET)}\n`);
      expect(printed.join('\n')).toContain('could not remove every secret');
    },
  );

  it.each(['project file', 'session output'])(
    'keeps what follows a key in a %s on its line, away from an old allow entry',
    async (kind) => {
      const text = `{ BEGIN\nEND ${encoded('SECRET-two')}\n`;
      const [local, staged] = kind === 'session output' ? putOutput(text) : putKind(kind, text);
      const file = staged.slice(repo.length + 1).replaceAll('\\', '/');
      put(join(repo, '.gitleaksignore'), `${file}:fake-rule:1\n`);
      await expect(recover(['r', 'r', 's'])).rejects.toMatchObject({ code: EXIT.LEAK_BLOCKED });
      for (const path of [local, staged]) {
        expect(readFileSync(path, 'utf8')).toBe(
          `{ [REDACTED:fake-key]\n ${encoded('SECRET-two')}\n`,
        );
      }
    },
  );

  it('keeps each record of a session on one line, also in a copy that differs', async () => {
    const [local, staged] = putKind('session', '{"t":"BEGIN"}\n{"t":"END"}\n');
    writeFileSync(staged, '{"t":"BEGIN"}\n{"t":"END"}\n{"t":"more"}\n');
    await recover(['r']);
    expect(readFileSync(local, 'utf8')).toBe('{"t":"[REDACTED:fake-key]"}\n\n');
    expect(readFileSync(staged, 'utf8')).toBe('{"t":"[REDACTED:fake-key]"}\n\n{"t":"more"}\n');
  });

  it('goes on when the project file is gone after its scan', async () => {
    const [local, staged] = putBoth('.planning/n.md', 'clean', SECRET);
    const { applyExtraRedact } = await import('./extras.ts');
    const [finding] = scanText(SECRET, 'shared/extras/p/.planning/n.md');
    const scanThenRemove = (path: string): Finding[] => {
      const found = scan(path);
      if (path === local) rmSync(local);
      return found;
    };
    expect(applyExtraRedact(finding, 'ts-1', map, scanThenRemove)).toBe(true);
    expect(readFileSync(staged, 'utf8')).toBe('[REDACTED:fake-rule]');
    expect(printed.join('\n')).toContain(`your version of ${local} differs`);
  });

  it('tells a memory note of a project named shared from a project file', async () => {
    const rel = '.planning/n.md';
    const [plan] = putBoth(rel, SECRET);
    map.projects.shared = { 'test-host': join(root, 'work', 'other') };
    const memory = join('memory', 'extras', 'p', rel);
    const dir = encodePath(join(root, 'work', 'other'));
    const note = put(join(root, '.claude', 'projects', dir, memory), SECRET);
    put(join(repo, 'shared/projects/shared', memory), SECRET);
    await recover([], true);
    for (const path of [plan, note]) {
      expect(readFileSync(path, 'utf8')).toBe('[REDACTED:fake-rule]');
    }
  });
});
