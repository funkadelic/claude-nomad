import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

/** Sandbox state reset for each test that exercises appendGitleaksIgnore. */
type Env = {
  originalNomadRepo: string | undefined;
  repoHome: string;
};

/**
 * Create a fresh temp directory as a fake REPO_HOME, point NOMAD_REPO at it,
 * and reset the module cache so config constants re-evaluate against the new
 * env. Must be called before each test; use `teardownEnv` in afterEach.
 */
function makeEnv(): Env {
  const originalNomadRepo = process.env.NOMAD_REPO;
  const repoHome = mkdtempSync(join(tmpdir(), 'nomad-core-test-'));
  process.env.NOMAD_REPO = repoHome;
  vi.resetModules();
  return { originalNomadRepo, repoHome };
}

/**
 * Restore the previous NOMAD_REPO value and clean up the temp directory.
 */
function teardownEnv(env: Env): void {
  vi.restoreAllMocks();
  vi.doUnmock('./core.ts');
  if (env.originalNomadRepo === undefined) {
    delete process.env.NOMAD_REPO;
  } else {
    process.env.NOMAD_REPO = env.originalNomadRepo;
  }
  rmSync(env.repoHome, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// isValidFingerprint
// ---------------------------------------------------------------------------

// isValidFingerprint is pure so it does not need the env sandbox.
// Import it at module scope (not inside test) - it is pure and not env-dependent.
import { isValidFingerprint } from './core.ts';

describe('isValidFingerprint', () => {
  it('returns false for empty string', () => {
    expect(isValidFingerprint('')).toBe(false);
  });

  it('returns false for whitespace-only string', () => {
    expect(isValidFingerprint('   ')).toBe(false);
  });

  it('returns true for a well-formed file:rule:line fingerprint', () => {
    expect(isValidFingerprint('path/to/file.jsonl:generic-api-key:42')).toBe(true);
  });

  it('returns false when the value contains a newline character', () => {
    expect(isValidFingerprint('path/to/file.jsonl:generic-api-key:42\ninjected')).toBe(false);
  });

  it('returns false when the value contains a carriage return', () => {
    expect(isValidFingerprint('path/to/file.jsonl:generic-api-key:42\rinjected')).toBe(false);
  });

  it('returns false for a value with only a trailing newline (not stripped before the guard)', () => {
    expect(isValidFingerprint('path/to/file.jsonl:generic-api-key:42\n')).toBe(false);
    expect(isValidFingerprint('path/to/file.jsonl:generic-api-key:42\r\n')).toBe(false);
  });

  it('returns true for a long but well-formed fingerprint within the 512-char cap', () => {
    const fp = 'shared/projects/my-long-project-name/session-transcript.jsonl:generic-api-key:9999';
    expect(fp.length).toBeLessThanOrEqual(512);
    expect(isValidFingerprint(fp)).toBe(true);
  });

  it('returns false for an over-length fingerprint (>512 chars)', () => {
    const fp = 'a'.repeat(513);
    expect(isValidFingerprint(fp)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// appendGitleaksIgnore (idempotent behavior)
// ---------------------------------------------------------------------------

describe('appendGitleaksIgnore', () => {
  let env: Env;

  beforeEach(() => {
    env = makeEnv();
  });

  afterEach(() => {
    teardownEnv(env);
  });

  it('creates a new .gitleaksignore with exactly one line when the file is absent', async () => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');
    expect(existsSync(ignPath)).toBe(false);

    append([{ Fingerprint: 'a:b:1' }], env.repoHome);

    const content = readFileSync(ignPath, 'utf8');
    expect(content).toBe('a:b:1\n');
  });

  it('is idempotent: calling twice yields exactly one matching line', async () => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    append([{ Fingerprint: 'a:b:1' }], env.repoHome);
    append([{ Fingerprint: 'a:b:1' }], env.repoHome);

    const content = readFileSync(join(env.repoHome, '.gitleaksignore'), 'utf8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    expect(lines.filter((l) => l === 'a:b:1')).toHaveLength(1);
  });

  it('appending a distinct fingerprint after an existing one preserves both with no duplicates', async () => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    append([{ Fingerprint: 'a:b:1' }], env.repoHome);
    append([{ Fingerprint: 'c:d:2' }], env.repoHome);

    const content = readFileSync(join(env.repoHome, '.gitleaksignore'), 'utf8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    expect(lines).toContain('a:b:1');
    expect(lines).toContain('c:d:2');
    expect(lines).toHaveLength(2);
  });

  it('is a no-op when the file already contains the fingerprint', async () => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');
    writeFileSync(ignPath, 'a:b:1\n', 'utf8');
    const before = readFileSync(ignPath, 'utf8');

    append([{ Fingerprint: 'a:b:1' }], env.repoHome);

    expect(readFileSync(ignPath, 'utf8')).toBe(before);
  });

  it('never writes a blank line for an empty fingerprint', async () => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    append([{ Fingerprint: '' }], env.repoHome);
    const ignPath = join(env.repoHome, '.gitleaksignore');
    expect(existsSync(ignPath)).toBe(false);
  });

  it('does not fuse onto a file that lacks a trailing newline', async () => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');
    // A hand-edited file with no trailing newline must not fuse the two
    // fingerprints onto one line (which would de-activate both ignore entries).
    writeFileSync(ignPath, 'a:b:1', 'utf8');

    append([{ Fingerprint: 'c:d:2' }], env.repoHome);

    const content = readFileSync(ignPath, 'utf8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    expect(lines).toEqual(['a:b:1', 'c:d:2']);
    expect(content).toBe('a:b:1\nc:d:2\n');
  });

  it('is a no-op when a CRLF-terminated file already contains the fingerprint', async () => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');
    writeFileSync(ignPath, 'a:b:1\r\nc:d:2\r\n', 'utf8');

    append([{ Fingerprint: 'a:b:1' }], env.repoHome);
    append([{ Fingerprint: 'a:b:1' }], env.repoHome);

    expect(readFileSync(ignPath, 'utf8')).toBe('a:b:1\r\nc:d:2\r\n');
  });
});

describe('appendGitleaksIgnore with a text hash', () => {
  let env: Env;

  beforeEach(() => {
    env = makeEnv();
  });

  afterEach(() => teardownEnv(env));

  it.each([
    [
      'writes the comment above a new entry',
      '# mine\r\n\r\nc:d:2',
      '\n# nomad-allow h a:b:1\na:b:1\n',
    ],
    ['adds only the comment to an entry that is there', 'a:b:1\r\n', '# nomad-allow h a:b:1\n'],
    ['adds nothing twice', '# nomad-allow h a:b:1\na:b:1\n', ''],
  ])('%s', async (_name, before, added) => {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    const ignPath = join(env.repoHome, '.gitleaksignore');
    writeFileSync(ignPath, before);
    append([{ Fingerprint: 'a:b:1', TextHash: 'h' }], env.repoHome);
    append([{ Fingerprint: 'a:b:1', TextHash: 'h' }], env.repoHome);
    expect(readFileSync(ignPath, 'utf8')).toBe(before + added);
  });
});

it('writes many entries at once, each line once', async () => {
  const env = makeEnv();
  try {
    const { appendGitleaksIgnore: append } = await import('./core.ts');
    const found = (Fingerprint: string, TextHash?: string) => ({ Fingerprint, TextHash });
    append(
      [found('a:b:1', 'h'), found('a:b:1', 'i'), found(''), found('a:b:1', 'h')],
      env.repoHome,
    );
    append([found('c:d:2')], env.repoHome);
    const text = readFileSync(join(env.repoHome, '.gitleaksignore'), 'utf8');
    expect(text).toBe('# nomad-allow h a:b:1\na:b:1\n# nomad-allow i a:b:1\nc:d:2\n');
  } finally {
    teardownEnv(env);
  }
});

describe('applyRedactions: a match of several lines', () => {
  const redact = async (
    content: string,
    matches: string[],
    isTranscript?: boolean,
  ): Promise<string> => {
    const { applyRedactions } = await import('./core.ts');
    const findings = matches.map((Match) => ({ StartLine: 1, Match, RuleID: 'k' }));
    return applyRedactions(content, findings, isTranscript);
  };

  it.each(['\n', '\r\n'])('keeps a transcript valid and later lines in place (%j)', async (eol) => {
    const lines = ['{"t":"BEGIN"}', '{"t":"x"}', '{"t":"END"}', '{"t":"z"}', ''];
    const key = ['BEGIN"}', '{"t":"x"}', '{"t":"END'].join(eol);
    const result = await redact(lines.join(eol), [key], true);
    expect(result).toBe(['{"t":"[REDACTED:k]"}', '', '', '{"t":"z"}', ''].join(eol));
  });

  it('keeps text after a secret on its line, unless it is part of a transcript record', async () => {
    expect(await redact('{ A\nB tail\n', ['A\nB'])).toBe('{ [REDACTED:k]\n tail\n');
    expect(await redact('A\nB tail\n', ['A\nB'], true)).toBe('[REDACTED:k]\n tail\n');
  });

  it('keeps the next line on its own when the match ends with a line break', async () => {
    expect(await redact('BEGIN\nEND\nnext\n', ['BEGIN\nEND\n'])).toBe('[REDACTED:k]\n\nnext\n');
  });

  it('works at the end of a file, and for two matches that share a line', async () => {
    expect(await redact('A\nB tail', ['A\nB'])).toBe('[REDACTED:k]\n tail');
    const both = await redact('A\nB C\nD\nlast', ['A\nB', 'C\nD']);
    expect(both).toBe('[REDACTED:k]\n [REDACTED:k]\n\nlast');
  });
});

it('replaces a secret again where two matches share a character', async () => {
  const { applyRedactions } = await import('./core.ts');
  const finding = { StartLine: 1, Match: ',key,', Secret: 'key', RuleID: 'k' };
  expect(applyRedactions('a,key,key,b', [finding])).toBe('a,[REDACTED:k],[REDACTED:k],b');
});

describe('isEachLocated', () => {
  const found = (Match: string, Secret?: string) => ({ StartLine: 1, Match, Secret, RuleID: 'k' });

  it.each([
    ['as often as reported', 'x key x key', [found('key'), found('x key', 'key')], true],
    ['once, though a second one was decoded', 'key a2V5', [found('key'), found('key')], false],
    ['not at all', 'a2V5', [found('key')], false],
    ['with no reported text', 'key', [found('')], false],
  ])('tells whether a secret is there %s', async (_name, content, findings, expected) => {
    const { isEachLocated } = await import('./core.ts');
    expect(isEachLocated(content, findings)).toBe(expected);
  });
});
