/**
 * Behaviour coverage for the Allow gate: a `.gitleaksignore` entry is written
 * only when every finding sharing that fingerprint was allowed.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { Finding } from '../gitleaks.scan.ts';
import { findingKey, type FindingAction } from './seams.ts';
import { applyDeferredAllows, type ClearedState } from './allow-gate.ts';

/** Build a session finding at a given column, sharing one fingerprint. */
function sessionFinding(col: number, file = 'shared/projects/p/sess1.jsonl'): Finding {
  return {
    RuleID: 'github-pat',
    File: file,
    StartLine: 1,
    StartColumn: col,
    EndColumn: col + 39,
    Match: 'REDACTED',
    Fingerprint: `${file}:github-pat:1`,
  };
}

/** Build a ClearedState with the given actions and optionally-populated ledgers. */
function state(
  entries: [Finding, FindingAction][],
  ledgers: Partial<Omit<ClearedState, 'actions'>> = {},
): ClearedState {
  return {
    actions: new Map(entries.map(([f, a]) => [findingKey(f), a])),
    droppedSids: ledgers.droppedSids ?? new Set(),
  };
}

describe('applyDeferredAllows', () => {
  /** Read the .gitleaksignore a gate run produced, or '' when none was written. */
  function ignoreAfter(
    findings: Finding[],
    s: ClearedState,
    changed: Set<string> | null = new Set(),
  ): string {
    const repo = mkdtempSync(join(tmpdir(), 'allow-gate-'));
    try {
      applyDeferredAllows(findings, s, repo, () => changed);
      const path = join(repo, '.gitleaksignore');
      return existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  it('writes the fingerprint when every finding sharing it is allowed', () => {
    const a = sessionFinding(1);
    const b = sessionFinding(51);
    const written = ignoreAfter(
      [a, b],
      state([
        [a, 'allow'],
        [b, 'allow'],
      ]),
    );
    expect(written).toBe(a.Fingerprint);
  });

  it('holds the fingerprint back when a peer was not allowed', () => {
    // Both share one fingerprint, so writing it would suppress the second
    // secret, which was never cleaned. The push stays blocked instead.
    const allowed = sessionFinding(1);
    const failed = sessionFinding(51);
    expect(allowed.Fingerprint).toBe(failed.Fingerprint);
    const written = ignoreAfter(
      [allowed, failed],
      state([
        [allowed, 'allow'],
        [failed, 'redact'],
      ]),
    );
    expect(written).toBe('');
  });

  it('writes only the entry of a file that is still what the push scanned', () => {
    const changed = sessionFinding(1);
    const same = sessionFinding(1, 'shared/projects/p/sess2.jsonl');
    const answers = state([
      [changed, 'allow'],
      [same, 'allow'],
    ]);
    expect(ignoreAfter([changed, same], answers, new Set([changed.File]))).toBe(same.Fingerprint);
  });

  it('writes nothing when it is not known what changed', () => {
    const allowed = sessionFinding(1);
    expect(ignoreAfter([allowed], state([[allowed, 'allow']]), null)).toBe('');
  });

  it('does not hold back an unrelated fingerprint on another line', () => {
    const allowed = sessionFinding(1);
    const elsewhere = sessionFinding(1, 'shared/projects/p/sess2.jsonl');
    const written = ignoreAfter(
      [allowed, elsewhere],
      state([
        [allowed, 'allow'],
        [elsewhere, 'redact'],
      ]),
    );
    expect(written).toBe(allowed.Fingerprint);
  });

  it('writes nothing for an allowed finding whose session was dropped', () => {
    // Drop wins: the content never reaches the push, so an ignore entry would
    // be stale.
    const allowed = sessionFinding(1);
    const written = ignoreAfter(
      [allowed],
      state([[allowed, 'allow']], { droppedSids: new Set(['sess1']) }),
    );
    expect(written).toBe('');
  });

  it('writes nothing for a finding with no recorded action', () => {
    // The `?? skip` fallback: a finding the prompt loop never answered for.
    const orphan = sessionFinding(1);
    expect(ignoreAfter([orphan], state([]))).toBe('');
  });

  it('writes the fingerprint for an allowed non-session finding', () => {
    // sessionIdFromFinding returns null for a skill path, so the drop-wins
    // guard short-circuits on the null branch.
    const skill = { ...sessionFinding(1), File: 'shared/skills/my-skill/SKILL.md' };
    expect(ignoreAfter([skill], state([[skill, 'allow']]))).toBe(skill.Fingerprint);
  });

  it('ignores findings the user did not allow', () => {
    const redacted = sessionFinding(1);
    const written = ignoreAfter([redacted], state([[redacted, 'redact']]));
    expect(written).toBe('');
  });
});

it.each([
  ['did not allow every secret', ['allow', 'redact'], true],
  ['git could not check whether the file changed', ['allow', 'allow'], false],
] as const)('escapes the file name in the notice that says %s', (part, answers, isKnown) => {
  const file = 'shared/skills/s/a\nfake line.md';
  const found = [sessionFinding(1, file), sessionFinding(51, file)];
  const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const s = state(found.map((f, i) => [f, answers[i]]));
    applyDeferredAllows(found, s, 'unused', () => (isKnown ? new Set() : null));
    const [message] = warned.mock.calls.map((c) => String(c[0]));
    expect(message).toContain(part);
    expect(message).toContain(String.raw`a\u000afake line.md`);
  } finally {
    warned.mockRestore();
  }
});

describe('empty fingerprints', () => {
  it('writes nothing and reports no blank id for an empty fingerprint', () => {
    const f = { ...sessionFinding(1), Fingerprint: '' };
    const repo = mkdtempSync(join(tmpdir(), 'allow-gate-'));
    const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      applyDeferredAllows([f], state([[f, 'allow']]), repo, () => new Set());
      expect(existsSync(join(repo, '.gitleaksignore'))).toBe(false);
      // The second half of the claim: no notice naming a blank fingerprint.
      const messages = warned.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('not allowing '))).toBe(false);
    } finally {
      warned.mockRestore();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
