import { describe, expect, it } from 'vitest';

import { copiesIn } from './copies.ts';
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

  it.each(['', 'short12'])('does not search for %j, which can be ordinary text', (value) => {
    expect(linesOf(`${value} ${value}`, target(value))).toEqual([]);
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
