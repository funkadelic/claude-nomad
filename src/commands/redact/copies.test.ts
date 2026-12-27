import { describe, expect, it } from 'vitest';

import { copiesIn, hitsIn, listPlaces } from './copies.ts';
import type { RedactFinding } from './core.ts';

const target = (Match: string, Secret?: string): RedactFinding => ({
  StartLine: 9,
  Match,
  Secret,
  RuleID: 'r',
});
const linesOf = (text: string, found: RedactFinding): number[] =>
  copiesIn(text, [found]).map((f) => f.StartLine);

describe('copiesIn', () => {
  it('finds the value without its context, once for each line', () => {
    const text = 'a VALUE-one VALUE-one\r\n\r\nb VALUE-one\n';
    expect(linesOf(text, target('key=VALUE-one', 'VALUE-one'))).toEqual([1, 3]);
  });

  it('gives nothing for the token nomad puts in place of a secret', () => {
    const found = target('REDACTED:generic-api-key');
    expect(linesOf('x [REDACTED:generic-api-key] y', found)).toEqual([]);
  });

  it.each(['', 'short12', 'a"b\\c"d', 'a\\"b\\"cd'])(
    'does not search for %j, which can be ordinary text',
    (value) => {
      expect(linesOf(`${value} ${value}`, target(value))).toEqual([]);
    },
  );

  const hex = '0123456789abcdef'.repeat(3).slice(0, 40);
  it.each([
    ['skips a possible commit hash', 'sourcegraph-access-token', hex, []],
    ['finds a new Sourcegraph token', 'sourcegraph-access-token', `sgp_${hex}`, [1]],
    ['finds the same value from another rule', 'generic-api-key', hex, [1]],
  ])('%s', (_name, RuleID, value, lines) => {
    expect(linesOf(`at ${value} ok`, { ...target(value), RuleID })).toEqual(lines);
  });

  it.each([
    ['in JSON, reported plain', 'a\\"b-VALUE', 'a"b-VALUE'],
    ['plain, reported in JSON', 'a"b-VALUE', 'a\\"b-VALUE'],
    ['of several lines in JSON', '{"t":"BEGIN\\nkey\\nEND"}', 'BEGIN\nkey\nEND'],
    ['of several lines, reported in JSON', 'BEGIN\nkey\nEND', 'BEGIN\\nkey\\nEND'],
  ])('finds a value %s', (_name, text, value) => {
    expect(linesOf(`first\n${text}\n`, target(value))).toEqual([2]);
  });
});

describe('hitsIn', () => {
  const value = '>>VALUE-é??~~~';
  const b64 = (text: string): string => Buffer.from(text).toString('base64');
  const hex = Buffer.from(value).toString('hex');
  const hits = (text: string, ...values: string[]): string[] =>
    hitsIn(
      text,
      values.map((v) => target(v)),
    ).map((h) => `${h.StartLine} ${h.Encoding ?? 'plain'} ${h.times}`);

  it.each([
    ['after one more character', `x${b64(value)}`, 'base64'],
    ['one byte into a text', b64(`-${value}-`), 'base64'],
    ['two bytes into a text', b64(`--${value} and more`), 'base64'],
    ['in base64url', `x${Buffer.from(value).toString('base64url')}`, 'base64'],
    ['in hex', `a${hex}`, 'hex'],
    ['in hex with mixed case', `x${hex.replace(/[a-f]/, (c) => c.toUpperCase())}`, 'hex'],
    ['in upper case hex', `A${hex.toUpperCase()}`, 'hex'],
  ])('finds a copy %s', (_name, text, as) => {
    expect(hits(`first\n${text}\n`, value)).toEqual([`2 ${as} 1`]);
  });

  it.each([
    ['\r\n', '\n'],
    ['\n', '\r\n'],
  ])('finds a value of several lines that has other line endings: %j', (own, other) => {
    const [text, copy] = [own, other].map((end) => `BEGIN${end}key${end}END`);
    expect(hits(`${copy}\n${JSON.stringify(copy)}\n${text}`, text)).toEqual([
      '1 plain 1',
      '4 plain 1',
      '5 plain 1',
    ]);
  });

  it('tells apart upper and lower case in a plain copy', () => {
    expect(hits(value.toLowerCase(), value)).toEqual([]);
  });

  it('finds a value in base64 of its JSON form', () => {
    expect(hits(b64('{"k":"BEGIN\\nEND"}'), 'BEGIN\nEND')).toEqual(['1 base64 1']);
  });

  it.each([
    ['another value', b64('VALUE-two and other text')],
    ['a part of the value', b64(value).slice(0, 12)],
    ['a Git commit hash', '0123456789abcdef'.repeat(3).slice(0, 40)],
  ])('does not take %s for a copy', (_name, text) => {
    expect(hits(text, value)).toEqual([]);
  });

  it('looks for the encoded forms of a value from 8 characters on', () => {
    expect(hits(`x${b64('short12')}`, 'short12')).toEqual([]);
    expect(hits(`x${b64('short123')}`, 'short123')).toEqual(['1 base64 1']);
  });

  it('counts the copies of each value, also where they overlap', () => {
    const outer = b64(value);
    expect(hits(`${outer} ${outer}\n${value}`, outer, value)).toEqual([
      '1 plain 2',
      '1 base64 2',
      '2 plain 1',
    ]);
  });

  it('can look for many long values', () => {
    const long = Array.from({ length: 300 }, (_, i) => `${i}-`.repeat(4000));
    expect(hits(`a\nx${b64(long[7])}`, ...long)).toEqual(['2 base64 1']);
  });
});

describe('listPlaces', () => {
  const places = (n: number): RedactFinding[] =>
    Array.from({ length: n }, (_, i) => ({ ...target('x'), StartLine: i + 1 }));

  it('names every place up to the limit', () => {
    expect(listPlaces('f', places(10)).split('\n')).toHaveLength(10);
  });

  it('escapes the rule, whose name can come from another machine', () => {
    const found = { ...target('x'), RuleID: 'a\nFAKE' };
    expect(listPlaces('f', [found])).toBe(String.raw`  f  line 9 [a\u000aFAKE]`);
  });

  it('says how a copy is encoded', () => {
    expect(listPlaces('f', [{ ...target('x'), Encoding: 'hex' }])).toBe('  f  line 9 [r] in hex');
  });

  it('counts the places beyond it', () => {
    const rows = listPlaces('f', places(12)).split('\n');
    expect(rows).toHaveLength(11);
    expect(rows.at(-2)).toBe('  f  line 10 [r]');
    expect(rows.at(-1)).toBe('  f  and 2 more');
  });
});
