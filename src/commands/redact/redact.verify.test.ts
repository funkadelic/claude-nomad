import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EXIT } from '../../core/exit-codes.ts';
import { encodePath } from '../../core/utils.json.ts';
import type { Finding, ScanFn } from '../push/gitleaks.scan.ts';
import type { RedactOpts } from './redact.ts';

const encoded = (text: string): string => `b64:${Buffer.from(text).toString('base64')}`;

/** A scanner that knows `SECRET-*` and `OTHER-*`, and decodes `b64:*` as gitleaks does. */
const scan: ScanFn = (path) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line, i) =>
      [...line.matchAll(/(SECRET|OTHER)-\w+|b64:([\w+/]+=*)/g)].map((m): Finding => {
        const value = m[2] === undefined ? m[0] : Buffer.from(m[2], 'base64').toString();
        return {
          RuleID: value.startsWith('OTHER') ? 'other-rule' : 'fake-rule',
          File: path,
          StartLine: i + 1,
          StartColumn: 1,
          EndColumn: 1,
          Match: value,
          Secret: value,
          Tags: m[2] === undefined ? [] : ['decoded:base64', 'decode-depth:1'],
          Fingerprint: '',
        };
      }),
    );

describe('nomad redact checks the files again', () => {
  let root: string;
  let dir: string;
  let main: string;
  let printed: string[];

  /** Write a file of session `s1`, or its main transcript for `''`. */
  function put(rel: string, text: string): string {
    const path = rel === '' ? main : join(dir, 's1', rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  /** Run the command an hour later; returns what it printed. */
  async function redact(opts: Partial<RedactOpts> = {}, scanner = scan): Promise<string> {
    const { cmdRedact } = await import('./redact.ts');
    cmdRedact({ id: 's1', ...opts }, () => Date.now() + 3_600_000, scanner);
    const said = printed.join('\n');
    expect(said).not.toMatch(/SECRET-|OTHER-|b64:/);
    return said;
  }

  /** `scan`, but `then` answers for a file that was scanned before. */
  function secondScan(then: ScanFn): ScanFn {
    const seen = new Set<string>();
    return (path) => {
      const again = seen.has(path);
      seen.add(path);
      return again ? then(path) : scan(path);
    };
  }

  beforeEach(() => {
    vi.resetModules();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'nomad-redact-verify-')));
    const proj = join(root, 'proj');
    dir = join(root, '.claude', 'projects', encodePath(proj));
    main = join(dir, 's1.jsonl');
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
    vi.stubEnv('NOMAD_REPO', root);
    execFileSync('git', ['init', '-q', root]);
    vi.stubEnv('NOMAD_HOST', 'test-host');
    writeFileSync(
      join(root, 'path-map.json'),
      JSON.stringify({ projects: { p: { 'test-host': proj } } }),
    );
    printed = [];
    for (const name of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, name).mockImplementation((...args) => void printed.push(args.join(' ')));
    }
    put('', 'clean\n');
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('succeeds when every secret is gone, and says where the originals are', async () => {
    put('', 'a SECRET-one\n');
    const tool = put('tool-results/o.txt', 'b SECRET-two\n');
    const said = await redact();
    expect(process.exitCode).toBeUndefined();
    expect(said).toContain('redacted 2 finding(s) in session s1; the originals are in');
    expect(said).toContain(join(root, '.cache', 'claude-nomad', 'backup'));
    expect(readFileSync(tool, 'utf8')).toBe('b [REDACTED:fake-rule]\n');
  });

  it('changes nothing when the session was written to while it looked for copies', async () => {
    put('', 'a SECRET-one\n');
    const tool = put('tool-results/o.txt', 'clean\n');
    const now = `a SECRET-one\n0x${Buffer.from('SECRET-one').toString('hex')}\n`;
    const said = await redact({}, (path) => {
      if (path === tool) {
        const later = new Date(Date.now() + 3_600_000);
        put('', now);
        utimesSync(main, later, later);
      }
      return scan(path);
    });
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('was modified recently');
    expect(readFileSync(main, 'utf8')).toBe(now);
  });

  it('fails when nothing could be replaced', async () => {
    put('', `${encoded('SECRET-one')}\n`);
    const said = await redact();
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('1 left:');
    expect(said).not.toContain('redacted 1');
  });

  it('fails when only some were replaced, and names those that are left', async () => {
    put('', `x SECRET-one\n${encoded('SECRET-two')}\n`);
    const agent = put('subagents/a.jsonl', `\n\n${encoded('SECRET-three')}\n`);
    const tool = put('tool-results/o.txt', 'SECRET-four\n');
    const said = await redact();
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('2 left:');
    expect(said).toContain(`${main}  line 2 [fake-rule]`);
    expect(said).toContain(`${agent}  line 3 [fake-rule]`);
    expect(said).not.toContain(`${tool}  line`);
    expect(readFileSync(tool, 'utf8')).toBe('[REDACTED:fake-rule]\n');
  });

  it('finds an encoded copy when a plain copy of it was allowed, and so not reported', async () => {
    put('', `SECRET-one\n${encoded('SECRET-one')}\n`);
    const said = await redact({}, (path) => scan(path)!.filter((f) => f.StartLine === 2));
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain(`${main}  line 2 [fake-rule]`);
  });

  it.each([
    ['fails', (): null => null],
    [
      'finds the file gone',
      (path: string): Finding[] | null => {
        rmSync(path);
        return null;
      },
    ],
  ])('does not call a file clean when the second scan %s', async (_name, then) => {
    put('', 'SECRET-one\n');
    const said = await redact({}, secondScan(then));
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain(`could not scan ${main} again`);
    expect(said).toContain('Wait 5 minutes, then run nomad redact s1 again');
    expect(said).not.toContain('redacted 1');
  });

  it('fails without a crash report when a file is gone before it is rewritten', async () => {
    const agent = put('subagents/a.jsonl', 'SECRET-two\n');
    const tool = put('tool-results/o.txt', 'clean\n');
    put('', 'SECRET-one\n');
    let scans = 0;
    const said = await redact({}, (path) => {
      const found = scan(path);
      // It changes in the check before Redact, so it is scanned again right before the rewrite.
      if (path === tool && ++scans === 1) writeFileSync(tool, 'still clean\n');
      else if (path === tool) rmSync(agent, { force: true });
      return found;
    });
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('could not redact session s1, so it can still hold a secret: ENOENT');
    expect(said).toContain('already changed have their originals in');
    expect(existsSync(join(root, '.cache', 'claude-nomad', 'crash'))).toBe(false);
  });

  it('succeeds with --rule when only other secrets are left, and says so', async () => {
    put('', 'SECRET-one OTHER-one\n');
    const said = await redact({ rule: 'fake-rule' });
    expect(process.exitCode).toBeUndefined();
    expect(said).toContain('only rule fake-rule; secrets of other rules are not touched');
    expect(said).toContain('redacted 1 finding(s)');
    expect(readFileSync(main, 'utf8')).toContain('OTHER-one');
  });

  it('is not stopped with --rule by a hidden copy of a secret that stays', async () => {
    put('', `SECRET-one\nOTHER-one\nx${Buffer.from('OTHER-one').toString('hex')}\n`);
    await redact({ rule: 'fake-rule' });
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(main, 'utf8')).toContain('[REDACTED:fake-rule]\nOTHER-one\n');
    await redact();
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(readFileSync(main, 'utf8')).toContain('OTHER-one\n');
  });

  it('fails with --rule when a secret of that rule is left', async () => {
    put('', `OTHER-one ${encoded('SECRET-one')}\n`);
    const said = await redact({ rule: 'fake-rule' });
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('1 left:');
    expect(said).not.toContain('[other-rule]');
  });

  it.each([
    ['says when it may not remove a secret', encoded('SECRET-one'), true],
    ['says nothing more when it can', 'SECRET-one', false],
  ])('in a dry run %s, and changes nothing', async (_name, text, isUnsure) => {
    put('', text);
    const said = await redact({ dryRun: true });
    expect(said).toContain(`${main}  line 1 [fake-rule]`);
    expect(said.includes(`may not be able to remove every secret from ${main}`)).toBe(isUnsure);
    expect(readFileSync(main, 'utf8')).toBe(text);
    expect(process.exitCode).toBeUndefined();
  });

  it('does not speak of changed files when a dry run fails', async () => {
    put('', 'SECRET-one');
    const said = await redact({ dryRun: true }, (path) => {
      const found = scan(path);
      rmSync(path);
      return found;
    });
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('ENOENT');
    expect(said).not.toContain('originals');
  });

  /** `scan` that reports a value only next to its key, as the rule for API keys does. */
  const keyed: ScanFn = (path) =>
    scan(path)!.filter((f) =>
      readFileSync(path, 'utf8').split('\n')[f.StartLine - 1].includes(`key=${f.Match}`),
    );

  it('changes nothing for a copy that the scanner does not report, in any file of the session', async () => {
    put('', 'key=SECRET-one\n\nwas SECRET-one, SECRET-one ok\n');
    const tool = put('tool-results/o.txt', '\nagain SECRET-one\n');
    // The match has the key in it, so a bare value is not replaced.
    const said = await redact({}, (path) =>
      keyed(path)!.map((f) => ({ ...f, Match: `key=${f.Match}` })),
    );
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('did not redact session s1, so nothing was changed');
    expect(said).toContain(`${main}  line 3 [fake-rule]`);
    expect(said).toContain(`${tool}  line 2 [fake-rule]`);
    expect(said).toContain('then run nomad redact s1 again');
    expect(readFileSync(main, 'utf8')).toContain('key=SECRET-one');
  });

  it('names a value only once when the second scan reports it too', async () => {
    const tool = put('tool-results/o.txt', 'SECRET-one\n');
    const said = await redact({}, (path) =>
      path === tool ? scan(path)!.map((f) => ({ ...f, Match: 'not there' })) : scan(path),
    );
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
    expect(said).toContain('1 left:');
  });

  it('replaces a commit hash the scanner reports, but is not stopped by it elsewhere', async () => {
    const hash = '0123456789abcdef'.repeat(3).slice(0, 40);
    put('', `sourcegraph ${hash}\n`);
    const tool = put('tool-results/o.txt', `commit ${hash}\n`);
    const said = await redact({}, (path) => {
      const isThere = path === main && readFileSync(path, 'utf8').includes(hash);
      const at = { File: path, StartLine: 1, StartColumn: 1, EndColumn: 1, Fingerprint: '' };
      return isThere ? [{ ...at, RuleID: 'sourcegraph-access-token', Match: hash }] : [];
    });
    expect(process.exitCode).toBeUndefined();
    expect(said).toContain('redacted 1 finding(s)');
    expect(readFileSync(main, 'utf8')).toBe('sourcegraph [REDACTED:sourcegraph-access-token]\n');
    expect(readFileSync(tool, 'utf8')).toBe(`commit ${hash}\n`);
  });

  it('replaces every copy of a possible commit hash in the file the scanner reports it in', async () => {
    const hash = '0123456789abcdef'.repeat(3).slice(0, 40);
    put('', `sourcegraph api_key = "${hash}"\n?access=${hash}&page=2\n`);
    const said = await redact({}, (path) => {
      // As gitleaks does: only a value with a quote after it, which is part of the match.
      const isThere = readFileSync(path, 'utf8').includes(`${hash}"`);
      const at = { File: path, StartLine: 1, StartColumn: 1, EndColumn: 1, Fingerprint: '' };
      const RuleID = 'sourcegraph-access-token';
      return isThere ? [{ ...at, RuleID, Match: `${hash}"`, Secret: hash }] : [];
    });
    expect(process.exitCode).toBeUndefined();
    expect(said).toContain('redacted 1 finding(s)');
    const token = '[REDACTED:sourcegraph-access-token]';
    expect(readFileSync(main, 'utf8')).toBe(
      `sourcegraph api_key = "${token}"\n?access=${token}&page=2\n`,
    );
  });

  it('is not stopped by a copy that an allow entry covers', async () => {
    put('', 'key=SECRET-one\nallowed SECRET-one\n');
    const file = 'shared/projects/p/s1.jsonl';
    const entry = `${file}:fake-rule:2`;
    const text = `${file}\0fake-rule\0allowed SECRET-one\n`;
    const hash = createHash('sha256').update(text).digest('hex');
    writeFileSync(join(root, '.gitleaksignore'), `# nomad-allow ${hash} ${entry}\n${entry}\n`);
    const said = await redact({}, (path) =>
      keyed(path)!.map((f) => ({ ...f, Match: `key=${f.Match}` })),
    );
    expect(process.exitCode).toBeUndefined();
    expect(said).toContain('redacted 1 finding(s)');
  });

  it('warns about such a copy in a dry run', async () => {
    put('', 'key=SECRET-one\n');
    const tool = put('tool-results/o.txt', 'SECRET-one\n');
    const said = await redact({ dryRun: true }, keyed);
    expect(said).toContain('nomad would not redact session s1');
    expect(said).toContain(`${tool}  line 1 [fake-rule]`);
    expect(process.exitCode).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32').each([false, true])(
    'refuses a transcript that is a link, and changes nothing (dry run: %s)',
    async (dryRun) => {
      const real = join(root, 'real.jsonl');
      writeFileSync(real, 'SECRET-one\n');
      rmSync(main);
      symlinkSync(real, main);
      const said = await redact({ dryRun });
      expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
      expect(said).toContain(`did not redact session s1: ${main} is a link`);
      expect(readFileSync(real, 'utf8')).toBe('SECRET-one\n');
      expect(existsSync(join(root, '.cache', 'claude-nomad', 'backup'))).toBe(false);
    },
  );

  it('has nothing to say about a transcript that is gone', async () => {
    const { linkBlocker } = await import('./redact.ts');
    expect(linkBlocker(join(root, 'gone.jsonl'))).toBeNull();
  });
});
