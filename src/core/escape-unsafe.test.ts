import { describe, expect, it } from 'vitest';

import { printable } from './escape-unsafe.ts';

describe('printable', () => {
  it('escapes cursor moves, title changes and hidden text', () => {
    expect(printable('a\u001b[2Kb\rc\u001b]0;x\u0007')).toBe(
      'a\\u001b[2Kb\\u000dc\\u001b]0;x\\u0007',
    );
    expect(printable('\u001b[8mhidden\u202e\u{e0001}')).toBe(
      '\\u001b[8mhidden\\u202e\\udb40\\udc01',
    );
  });

  it("keeps newlines, tabs and nomad's own colors", () => {
    const own = '\u001b[31m\u001b[1mx\u001b[22m\u001b[39m\n\t\u001b[2m\u26a0\ufe0e\u001b[22m';
    expect(printable(own)).toBe(own);
  });
});
