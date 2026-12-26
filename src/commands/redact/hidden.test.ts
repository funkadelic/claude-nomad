import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Finding, ScanFn } from '../push/gitleaks.scan.ts';
import { hiddenCopies, type Place, scanOnce } from './hidden.ts';

const VALUE = 'SECRET-value-one';
const b64 = (text: string): string => Buffer.from(text).toString('base64');

/** A finding on `line`, encoded when it has `tags`. */
const found = (line: number, over: Partial<Finding> = {}): Finding => ({
  RuleID: 'r',
  File: 'f',
  StartLine: line,
  StartColumn: 1,
  EndColumn: 1,
  Match: VALUE,
  Secret: VALUE,
  Fingerprint: '',
  ...over,
});
const inBase64 = { Tags: ['decoded:base64', 'decode-depth:1'] };

describe('hiddenCopies', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'nomad-hidden-')));
    execFileSync('git', ['init', '-q', root]);
    vi.stubEnv('NOMAD_REPO', root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const put = (name: string, text: string, over: Partial<Place> = {}): Place => {
    writeFileSync(join(root, name), text);
    return { path: join(root, name), stagedRel: name, isRedacted: name === 'own', ...over };
  };
  /** The hidden copies as `file:line`, when a scan reports `reports` for each file. */
  const look = (
    places: Place[],
    reports: Record<string, Finding[]>,
    opts?: Parameters<typeof hiddenCopies>[2],
  ): string[] =>
    hiddenCopies(places, (_path, o) => reports[String(o?.stagedRel)] ?? null, opts).flatMap((p) =>
      p.findings.map((f) => `${p.stagedRel}:${f.StartLine}`),
    );

  it('is empty when gitleaks reports every copy, plain or encoded', () => {
    const own = put('own', `${VALUE}\n${b64(VALUE)}\n`);
    const other = put('other', `${VALUE} ${VALUE}\n${b64(VALUE)}`);
    const reports = {
      own: [found(1), found(2, inBase64)],
      other: [found(1), found(1), found(2, inBase64)],
    };
    expect(look([own, other], reports)).toEqual([]);
  });

  it('counts a value that two rules report only once', () => {
    const own = put('own', `${b64(VALUE)} x${b64(VALUE)}`);
    const twice = [found(1, inBase64), found(1, { ...inBase64, RuleID: 'other' })];
    expect(look([own], { own: twice })).toEqual(['own:1']);
  });

  it('knows a copy of an encoded text that gitleaks only reports decoded', () => {
    const encoded = b64(VALUE);
    const own = put('own', `key=${encoded}`);
    const other = put('other', `${encoded}\n${encoded} x${encoded}`);
    const key = found(1, { Match: `key=${encoded}`, Secret: encoded, RuleID: 'key' });
    const reports = {
      own: [key, found(1, inBase64)],
      other: [found(1, inBase64), found(2, inBase64)],
    };
    expect(look([own, other], reports)).toEqual(['other:2', 'other:2']);
  });

  it('does not take a finding in one encoding for a copy in another', () => {
    const own = put('own', `${VALUE} x${b64(VALUE)}`);
    const percent = { Tags: ['decoded:percent', 'decode-depth:1'] };
    const deep = { Tags: ['decoded:percent', 'decoded:base64', 'decode-depth:2'] };
    const mixed = { Tags: ['decoded:base64', 'decoded:percent', 'decode-depth:1'] };
    const twice = { Tags: ['decoded:base64', 'decode-depth:2'] };
    for (const tags of [percent, deep, mixed, twice]) {
      expect(look([own], { own: [found(1), found(1, tags)] })).toEqual(['own:1']);
    }
  });

  it('counts each value and each encoding on a line by itself', () => {
    const second = { Match: 'SECRET-value-two', Secret: 'SECRET-value-two' };
    const own = put('own', `${second.Match} ${VALUE}`);
    const pair = `${b64(VALUE)} x${b64(VALUE)}`;
    const other = put('other', `${VALUE} ${pair}\n${b64(second.Match)} ${pair}`);
    const reports = {
      own: [found(1, second), found(1)],
      other: [
        ...[found(1), found(1, inBase64)],
        ...[found(2, { ...second, ...inBase64 }), found(2, inBase64)],
      ],
    };
    expect(look([own, other], reports)).toEqual(['other:1', 'other:2']);
  });

  it('does not count what push does not ask about', () => {
    const own = put('own', VALUE);
    const other = put('other', `${VALUE}\n${VALUE}`, { isAsked: (f) => f.StartLine === 2 });
    expect(look([own, other], { own: [found(1)], other: [found(1), found(2)] })).toEqual([
      'other:1',
    ]);
  });

  it('knows a value that is reported with JSON escapes in one place', () => {
    const own = put('own', 'a"b-SECRET');
    const other = put('other', String.raw`a\"b-SECRET`);
    const plain = { Match: 'a"b-SECRET', Secret: 'a"b-SECRET' };
    const escaped = { Match: String.raw`a\"b-SECRET`, Secret: String.raw`a\"b-SECRET` };
    expect(look([own, other], { own: [found(1, plain)], other: [found(1, escaped)] })).toEqual([]);
    expect(look([own, other], { own: [found(1, plain)], other: [] })).toEqual(['other:1']);
  });

  it('counts all copies as hidden when the scan of a file fails, and none to redact', () => {
    const other = put('other', VALUE);
    expect(look([put('own', VALUE), other], { own: [found(1)] })).toEqual(['other:1']);
    expect(look([put('own', VALUE), other], {})).toEqual([]);
  });

  it('finds a copy that moves to another line when the text above it goes', () => {
    const key = `BEGIN\n${VALUE}\nEND`;
    const own = put('own.jsonl', `{"k":"${key} x${b64(key)}"}\n`, { isRedacted: true });
    const whole = { Match: key, Secret: key };
    expect(look([own], { 'own.jsonl': [found(1, whole)] })).toEqual(['own.jsonl:1']);
  });

  describe('with one rule', () => {
    const other = { RuleID: 'other', Match: 'OTHER-value-two', Secret: 'OTHER-value-two' };
    const rest = b64(`~${other.Match}`);

    it('leaves the secrets of other rules out, as they stay', () => {
      const own = put('own', `${VALUE} ${other.Match}\n${rest}`);
      const reports = { own: [found(1), found(1, other)] };
      expect(look([own], reports, { rule: 'r' })).toEqual([]);
      expect(look([own], reports)).toEqual(['own:2']);
    });

    it('looks for one that goes with it, but not for one on a line that stays', () => {
      const encoded = { ...other, ...inBase64 };
      const line = found(1, { Match: b64(other.Match), Secret: b64(other.Match) });
      const own = put('own', `key=${b64(other.Match)}\n${rest}`);
      expect(look([own], { own: [line, found(1, encoded)] }, { rule: 'r' })).toContain('own:2');
      const apart = put('own', `${VALUE}\n${b64(other.Match)}\n${rest}`);
      const reports = { own: [found(1), found(2, encoded)] };
      expect(look([apart], reports, { rule: 'r' })).toEqual([]);
    });
  });

  it('lists the other files only when there is something to redact', () => {
    const others = vi.fn(() => [put('other', VALUE)]);
    expect(look([put('own', 'x')], { own: [] }, { others })).toEqual([]);
    expect(others).not.toHaveBeenCalled();
    expect(look([put('own', VALUE)], { own: [found(1)], other: [] }, { others })).toEqual([
      'other:1',
    ]);
  });

  it('fails when a file cannot be read', () => {
    const gone = { path: join(root, 'gone'), stagedRel: 'gone', isRedacted: false };
    expect(() => look([put('own', VALUE), gone], { own: [found(1)] })).toThrow('ENOENT');
  });

  it('is fast for many values in a large file', () => {
    const values = Array.from({ length: 30 }, (_, i) => `SECRET-${i}-${'v'.repeat(30)}`);
    const own = put('own', values.join('\n'));
    const other = put('other', `${b64('some text. '.repeat(9))}\n`.repeat(200_000) + values[0]);
    const reports = values.map((v, i) => found(i + 1, { Match: v, Secret: v }));
    const start = Date.now();
    expect(look([own, other], { own: reports, other: [] })).toEqual(['other:200001']);
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it('uses up what the check found, but scans changed text again', () => {
    const { path } = put('own', VALUE);
    const real = vi.fn<ScanFn>(() => [found(1)]);
    const { look: check, scan } = scanOnce(real);
    check(path, { stagedRel: 'own' });
    expect(scan(path, { stagedRel: 'own' })).toEqual([found(1)]);
    expect(real).toHaveBeenCalledTimes(1);
    scan(path, { stagedRel: 'own' });
    expect(real).toHaveBeenCalledTimes(2);
    check(path);
    writeFileSync(path, 'changed');
    scan(path);
    expect(real).toHaveBeenCalledTimes(4);
    rmSync(path);
    check(path);
    scan(path);
    expect(real).toHaveBeenCalledTimes(6);
  });
});
