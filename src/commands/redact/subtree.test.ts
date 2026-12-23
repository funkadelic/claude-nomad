import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// listSubtreeFiles
// ---------------------------------------------------------------------------

describe('listSubtreeFiles', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nomad-subtree-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns all regular files recursively (jsonl, meta.json, txt)', async () => {
    const { listSubtreeFiles } = await import('./subtree.ts');
    const sessionDir = join(tmpDir, 'sid123');
    const subagentsDir = join(sessionDir, 'subagents');
    const toolResultsDir = join(sessionDir, 'tool-results');
    mkdirSync(subagentsDir, { recursive: true });
    mkdirSync(toolResultsDir, { recursive: true });
    writeFileSync(join(subagentsDir, 'agent-1.jsonl'), '{}');
    writeFileSync(join(subagentsDir, 'agent-1.meta.json'), '{}');
    writeFileSync(join(toolResultsDir, 'toolu_abc.txt'), 'output');

    const result = listSubtreeFiles(sessionDir);

    expect(result).toHaveLength(3);
    expect(result.some((p) => p.endsWith('agent-1.jsonl'))).toBe(true);
    expect(result.some((p) => p.endsWith('agent-1.meta.json'))).toBe(true);
    expect(result.some((p) => p.endsWith('toolu_abc.txt'))).toBe(true);
  });

  it('returns [] when the session dir does not exist', async () => {
    const { listSubtreeFiles } = await import('./subtree.ts');
    const missingDir = join(tmpDir, 'does-not-exist');
    expect(listSubtreeFiles(missingDir)).toEqual([]);
  });

  it('returns [] when the session dir exists but is empty', async () => {
    const { listSubtreeFiles } = await import('./subtree.ts');
    const sessionDir = join(tmpDir, 'empty-sid');
    mkdirSync(sessionDir, { recursive: true });
    expect(listSubtreeFiles(sessionDir)).toEqual([]);
  });

  it('returns [] when sessionDir is a file (not a directory)', async () => {
    const { listSubtreeFiles } = await import('./subtree.ts');
    const notADir = join(tmpDir, 'not-a-dir');
    writeFileSync(notADir, 'not a directory');
    expect(listSubtreeFiles(notADir)).toEqual([]);
  });

  it('skips symlinks and does not follow them out of the subtree', async () => {
    const { listSubtreeFiles } = await import('./subtree.ts');
    const sessionDir = join(tmpDir, 'sid-sym');
    mkdirSync(sessionDir, { recursive: true });
    const realFile = join(tmpDir, 'outside.txt');
    writeFileSync(realFile, 'outside');
    // Create a symlink inside the session dir pointing outside.
    symlinkSync(realFile, join(sessionDir, 'link.txt'));
    // The symlink should be excluded.
    expect(listSubtreeFiles(sessionDir)).toEqual([]);
  });

  it('returns sorted paths', async () => {
    const { listSubtreeFiles } = await import('./subtree.ts');
    const sessionDir = join(tmpDir, 'sid-sort');
    const subDir = join(sessionDir, 'z-dir');
    const aDir = join(sessionDir, 'a-dir');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(aDir, { recursive: true });
    writeFileSync(join(subDir, 'z.txt'), '');
    writeFileSync(join(aDir, 'a.txt'), '');

    const result = listSubtreeFiles(sessionDir);
    expect(result).toHaveLength(2);
    expect(result[0]).toContain('a-dir');
    expect(result[1]).toContain('z-dir');
  });
});

// ---------------------------------------------------------------------------
// newestSubtreeMtimeMs
// ---------------------------------------------------------------------------

describe('newestSubtreeMtimeMs', () => {
  it('returns the main mtime when no subtree files are given', async () => {
    const { newestSubtreeMtimeMs } = await import('./subtree.ts');
    const statMtime = (_p: string) => 1000;
    expect(newestSubtreeMtimeMs('/main/sid.jsonl', [], statMtime)).toBe(1000);
  });

  it('returns the subtree file mtime when it is newer than the main mtime', async () => {
    const { newestSubtreeMtimeMs } = await import('./subtree.ts');
    const mtimes: Record<string, number> = {
      '/main/sid.jsonl': 1000,
      '/main/sid/subagents/agent-1.jsonl': 9999,
    };
    const statMtime = (p: string) => mtimes[p] ?? 0;

    const result = newestSubtreeMtimeMs(
      '/main/sid.jsonl',
      ['/main/sid/subagents/agent-1.jsonl'],
      statMtime,
    );

    expect(result).toBe(9999);
  });

  it('returns the main mtime when it is newer than all subtree files', async () => {
    const { newestSubtreeMtimeMs } = await import('./subtree.ts');
    const mtimes: Record<string, number> = {
      '/main/sid.jsonl': 5000,
      '/main/sid/subagents/agent-1.jsonl': 1000,
      '/main/sid/tool-results/x.txt': 2000,
    };
    const statMtime = (p: string) => mtimes[p] ?? 0;

    const result = newestSubtreeMtimeMs(
      '/main/sid.jsonl',
      ['/main/sid/subagents/agent-1.jsonl', '/main/sid/tool-results/x.txt'],
      statMtime,
    );

    expect(result).toBe(5000);
  });

  it('returns max when subtree file mtime equals main mtime', async () => {
    const { newestSubtreeMtimeMs } = await import('./subtree.ts');
    const statMtime = (_p: string) => 3000;

    expect(
      newestSubtreeMtimeMs('/main/sid.jsonl', ['/main/sid/subagents/agent-1.jsonl'], statMtime),
    ).toBe(3000);
  });

  it('uses real statSync when no statMtime is injected', async () => {
    const { newestSubtreeMtimeMs } = await import('./subtree.ts');
    const dir = mkdtempSync(join(tmpdir(), 'nomad-mtime-'));
    try {
      const mainPath = join(dir, 'sid.jsonl');
      const agentPath = join(dir, 'agent-1.jsonl');
      writeFileSync(mainPath, '{}');
      writeFileSync(agentPath, '{}');
      const result = newestSubtreeMtimeMs(mainPath, [agentPath]);
      expect(result).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spans tool-results files: a newer tool-results file raises the mtime', async () => {
    const { newestSubtreeMtimeMs } = await import('./subtree.ts');
    const mtimes: Record<string, number> = {
      '/main/sid.jsonl': 1000,
      '/main/sid/subagents/agent-1.jsonl': 2000,
      '/main/sid/tool-results/x.txt': 9999,
    };
    const statMtime = (p: string) => mtimes[p] ?? 0;

    const result = newestSubtreeMtimeMs(
      '/main/sid.jsonl',
      ['/main/sid/subagents/agent-1.jsonl', '/main/sid/tool-results/x.txt'],
      statMtime,
    );

    expect(result).toBe(9999);
  });
});

// ---------------------------------------------------------------------------
// isSubtreeActive
// ---------------------------------------------------------------------------

describe('isSubtreeActive', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nomad-active-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns true when the newest subtree file was modified within the window', async () => {
    const { isSubtreeActive } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    const agentPath = join(tmpDir, 'agent-1.jsonl');
    writeFileSync(mainPath, '{}');
    writeFileSync(agentPath, '{}');
    // now == just after the writes, so the delta is well under the 5-minute window.
    expect(isSubtreeActive(mainPath, [agentPath], Date.now())).toBe(true);
  });

  it('returns false when the newest subtree mtime is older than the window', async () => {
    const { isSubtreeActive } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    writeFileSync(mainPath, '{}');
    // now is 6 minutes ahead of the just-written file, past the 5-minute window.
    expect(isSubtreeActive(mainPath, [], Date.now() + 6 * 60 * 1000)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// applySubtreeRedactions
// ---------------------------------------------------------------------------

describe('applySubtreeRedactions', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nomad-apply-sub-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('redacts main file when mainFindings is non-empty', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    writeFileSync(mainPath, '{"text":"real-secret"}\n');

    const { total, dirty } = applySubtreeRedactions(
      mainPath,
      [{ StartLine: 1, Match: 'real-secret', RuleID: 'r1' }],
      [],
      { ts: 'ts-x', scan: () => [], dryRun: false },
    );

    expect(total).toBe(1);
    expect(dirty).toHaveLength(1);
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(mainPath, 'utf8')).toContain('[REDACTED:r1]');
    expect(readFileSync(mainPath, 'utf8')).not.toContain('real-secret');
  });

  it('tells which files it changed, and leaves one that changed meanwhile alone', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const [main, same, live] = ['sid.jsonl', 'same.txt', 'live.txt'].map((n) => join(tmpDir, n));
    for (const p of [main, same, live]) writeFileSync(p, 'real-secret\n');
    const finding = (Match: string) => ({ StartLine: 1, Match, RuleID: 'r1' });
    const growing = {
      ...finding('x'),
      get Match() {
        writeFileSync(live, 'real-secret\nnew line\n');
        return 'real-secret';
      },
    };
    const notes: string[] = [];
    const rewritten: string[] = [];
    const { dirty, changed } = applySubtreeRedactions(
      main,
      [finding('real-secret')],
      [same, live],
      {
        ts: 'ts-x',
        scan: (p) => [p === live ? growing : finding('not-there')] as never,
        dryRun: false,
        note: (msg) => notes.push(msg),
        onRewrite: (p) => rewritten.push(p),
      },
    );
    expect(rewritten).toEqual([main]);
    expect(changed).toEqual([live]);
    expect(dirty.map((e) => e.path)).toEqual([main, same]);
    expect(readFileSync(live, 'utf8')).toBe('real-secret\nnew line\n');
    expect(notes[1]).toContain('live.txt changed while nomad was redacting it');
  });

  it('warns and leaves the file unchanged when a finding match is not located', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid\u200b.jsonl');
    const original = '{"text":"clean content"}\n';
    writeFileSync(mainPath, original);
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((m?: unknown) => {
      logged.push(String(m));
    });

    // A finding whose Match value does not appear in the file: applyRedactions
    // locates nothing, so the rewrite is a no-op and the warning must fire.
    const { total } = applySubtreeRedactions(
      mainPath,
      [{ StartLine: 1, Match: 'not-in-the-file', RuleID: 'r1' }],
      [],
      { ts: 'ts-x', scan: () => [], dryRun: false },
    );
    spy.mockRestore();

    expect(total).toBe(1);
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(mainPath, 'utf8')).toBe(original);
    expect(logged.join('')).toContain(String.raw`sid\u200b.jsonl: finding match values`);
  });

  it('redacts a subtree file when scan returns a finding', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    const txtPath = join(tmpDir, 'x.txt');
    writeFileSync(mainPath, '{"text":"clean"}\n');
    writeFileSync(txtPath, 'secret-value\n');

    const fakeScan = (p: string) =>
      p === txtPath
        ? [
            {
              RuleID: 'r1',
              StartLine: 1,
              Match: 'secret-value',
              StartColumn: 1,
              EndColumn: 12,
              File: p,
              Fingerprint: 'fp',
            },
          ]
        : [];

    const { total, dirty } = applySubtreeRedactions(mainPath, [], [txtPath], {
      ts: 'ts-x',
      scan: fakeScan,
      dryRun: false,
    });

    expect(total).toBe(1);
    expect(dirty).toHaveLength(1);
    expect(dirty[0].path).toBe(txtPath);
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(txtPath, 'utf8')).toContain('[REDACTED:r1]');
  });

  it('dry-run: dirty list populated but no writes performed', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    const original = '{"text":"real-secret"}\n';
    writeFileSync(mainPath, original);

    const { total, dirty } = applySubtreeRedactions(
      mainPath,
      [{ StartLine: 1, Match: 'real-secret', RuleID: 'r1' }],
      [],
      { ts: 'ts-x', scan: () => [], dryRun: true },
    );

    expect(total).toBe(1);
    expect(dirty).toHaveLength(1);
    const { readFileSync } = await import('node:fs');
    // File must be unchanged (dry-run, no write).
    expect(readFileSync(mainPath, 'utf8')).toBe(original);
  });

  it('rule filter excludes non-matching subtree findings', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    const agentPath = join(tmpDir, 'agent-1.jsonl');
    writeFileSync(mainPath, '{"text":"clean"}\n');
    writeFileSync(agentPath, '{"a":"AAA","b":"BBB"}\n');

    const fakeScan = (p: string) =>
      p === agentPath
        ? [
            {
              RuleID: 'rule-a',
              StartLine: 1,
              Match: 'AAA',
              StartColumn: 1,
              EndColumn: 3,
              File: p,
              Fingerprint: 'fa',
            },
            {
              RuleID: 'rule-b',
              StartLine: 1,
              Match: 'BBB',
              StartColumn: 8,
              EndColumn: 10,
              File: p,
              Fingerprint: 'fb',
            },
          ]
        : [];

    const { total } = applySubtreeRedactions(mainPath, [], [agentPath], {
      rule: 'rule-a',
      ts: 'ts-x',
      scan: fakeScan,
      dryRun: false,
    });

    expect(total).toBe(1);
    const { readFileSync } = await import('node:fs');
    const content = readFileSync(agentPath, 'utf8');
    expect(content).toContain('[REDACTED:rule-a]');
    expect(content).not.toContain('[REDACTED:rule-b]');
    expect(content).toContain('BBB');
  });

  it('reports a subtree scan failure and rewrites nothing', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    const agentPath = join(tmpDir, 'agent-1.jsonl');
    writeFileSync(mainPath, '{"text":"secret"}\n');
    writeFileSync(agentPath, '{"text":"content"}\n');

    const { total, failed } = applySubtreeRedactions(
      mainPath,
      [{ StartLine: 1, Match: 'secret', RuleID: 'r1' }],
      [agentPath],
      { ts: 'ts-x', scan: (_p) => null, dryRun: false },
    );

    expect(total).toBe(1);
    expect(failed).toEqual([agentPath]);
    const { readFileSync } = await import('node:fs');
    // The main file keeps its secret: a failed scan aborts every write.
    expect(readFileSync(mainPath, 'utf8')).toContain('secret');
    expect(readFileSync(mainPath, 'utf8')).not.toContain('[REDACTED');
  });

  it('rule filter skips a file whose raw findings are all filtered out', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    const agentPath = join(tmpDir, 'agent-1.jsonl');
    writeFileSync(mainPath, '{"text":"clean"}\n');
    writeFileSync(agentPath, '{"a":"AAA"}\n');

    // scan returns a finding for rule-b only; the caller requests rule-a.
    // filtered.length === 0 -> the file is skipped.
    const fakeScan = (p: string) =>
      p === agentPath
        ? [
            {
              RuleID: 'rule-b',
              StartLine: 1,
              Match: 'AAA',
              StartColumn: 1,
              EndColumn: 3,
              File: p,
              Fingerprint: 'fb',
            },
          ]
        : [];

    const { total, dirty } = applySubtreeRedactions(mainPath, [], [agentPath], {
      rule: 'rule-a',
      ts: 'ts-x',
      scan: fakeScan,
      dryRun: false,
    });

    expect(total).toBe(0);
    expect(dirty).toEqual([]);
    // Agent file is untouched (all raw findings were filtered out).
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(agentPath, 'utf8')).toBe('{"a":"AAA"}\n');
  });

  it('returns total=0 and empty dirty list when everything is clean', async () => {
    const { applySubtreeRedactions } = await import('./subtree.ts');
    const mainPath = join(tmpDir, 'sid.jsonl');
    writeFileSync(mainPath, '{"text":"clean"}\n');

    const { total, dirty } = applySubtreeRedactions(mainPath, [], [], {
      ts: 'ts-x',
      scan: () => [],
      dryRun: false,
    });

    expect(total).toBe(0);
    expect(dirty).toEqual([]);
  });
});
