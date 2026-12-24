import { describe, expect, it } from 'vitest';

import { copiesIn, listPlaces } from './copies.ts';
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

  it('counts the places beyond it', () => {
    const rows = listPlaces('f', places(12)).split('\n');
    expect(rows).toHaveLength(11);
    expect(rows.at(-2)).toBe('  f  line 10 [r]');
    expect(rows.at(-1)).toBe('  f  and 2 more');
  });
});
