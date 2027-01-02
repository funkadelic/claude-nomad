import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Finding } from '../gitleaks.scan.ts';
import { type StoppedAfter, withFindings } from './findings-list.ts';

const VALUE = 'abcd-SECRET-value-in-the-middle-wxyz';
const SESSION = 'shared/projects/app/sid1.jsonl';
const SKILL = 'shared/skills/one/SKILL.md';

describe('withFindings', () => {
  let repo: string;
  const map = { projects: {} };

  /** A finding for `value` on line 1 of `file`, which gets that line. */
  function finding(file: string, value = VALUE, line = `key = ${value}`): Finding {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), `${line}\n`);
    return {
      RuleID: 'some-rule',
      File: file,
      StartLine: 1,
      StartColumn: line.indexOf(value) + 1,
      EndColumn: line.indexOf(value) + value.length,
      Match: 'REDACTED',
      Secret: 'REDACTED',
      Fingerprint: `${file}:some-rule:1`,
    };
  }
  const listAfter = (after: StoppedAfter, ...findings: Finding[]): string => {
    const verdict = { leak: true, verdictRow: '', recovery: 'stopped', findings };
    return String(withFindings(verdict, map, repo, Date.now, after));
  };
  const list = (...findings: Finding[]): string => listAfter('scan', ...findings);

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'nomad-findings-'));
    // The home folder has the skill too, so nomad can redact it.
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, repo);
    mkdirSync(join(repo, '.claude/skills/one'), { recursive: true });
    writeFileSync(join(repo, '.claude/skills/one/SKILL.md'), 'text\n');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
  });

  it('adds nothing when the scan found nothing it can name', () => {
    expect(list()).toBe('stopped');
  });

  it('describes a finding without its value, and gives the command that allows it', () => {
    const text = list(finding(SKILL));
    expect(text).toMatch(/^stopped\n\nFinding 1\/1: some-rule\n/);
    expect(text).toContain(`  file:  ${SKILL}:1\n`);
    expect(text).toContain('  value: abcd...wxyz');
    expect(text).toContain('  near:  key =\n');
    expect(text).toContain(`  allow: nomad allow "${SKILL}:some-rule:1"\n`);
    expect(text).toContain('nomad push --redact-all. That redacts everything you did not allow');
    expect(text).not.toContain('SECRET');
  });

  it('gives the command a condition when it would also allow another secret on the line', () => {
    const [one, two] = ['first-SECRET-of-the-line', 'second-SECRET-of-the-line'];
    const line = `${one} ${two}`;
    const text = list(finding(SESSION, one, line), finding(SESSION, two, line));
    expect(text).toContain('Finding 2/2');
    expect(text.match(/allow: only if no secret on this line is real: nomad allow/g)).toHaveLength(
      2,
    );
    expect(text).not.toContain('allow: nomad allow');
    expect(text).not.toContain('SECRET');
  });

  it('says why Redact would stop instead of suggesting it', () => {
    const text = list(finding(SKILL), finding(SESSION), finding('shared/settings.base.json'));
    expect(text).toContain('nomad push --redact-all would stop now:');
    expect(text).toContain('    - session sid1: local transcript not found');
    expect(text).toContain(
      '    - shared/settings.base.json: nomad does not change this kind of file',
    );
    expect(text).not.toContain('That redacts everything');
  });

  it('does not suggest Redact again after it left a secret', () => {
    const text = listAfter('redact', finding(SKILL));
    expect(text).toContain('nomad could not redact it');
    expect(text).toContain('run its nomad allow command again');
    expect(text).not.toContain('--redact-all');
  });

  it('says that the allow entries were taken back', () => {
    expect(listAfter('allow', finding(SKILL))).toContain('nothing from this run is allowed');
    expect(list(finding(SKILL))).not.toContain('from this run');
  });

  it('gives no command for a name that nomad allow refuses', () => {
    const text = list({ ...finding(SESSION), Fingerprint: 'x'.repeat(513) });
    expect(text).toContain('Finding 1/1');
    expect(text).not.toContain('  allow:');
  });

  it('lists the first 20 and counts the rest', () => {
    const many = Array.from({ length: 23 }, (_, i) => finding(`shared/projects/app/s${i}.jsonl`));
    const text = list(...many);
    expect(text).toContain('Finding 20/23');
    expect(text).not.toContain('Finding 21/23');
    expect(text).toContain('And 3 more that are not listed.');
  });
});
