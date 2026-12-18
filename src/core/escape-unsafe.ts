/**
 * Terminal-output escaping. A file name, path or git message can hold characters
 * that move the cursor, hide text or fake a line of nomad's own output.
 */

/** A control, format (bidi, zero-width) or line-separator character. */
const UNSAFE_CHAR_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const UNSAFE_CHARS_RE = new RegExp(UNSAFE_CHAR_RE.source, 'gu');

/** A color code from `render/color.ts` or git (reset is an empty one), or any unsafe character. */
const PRINTED_RE = new RegExp(
  String.raw`${String.fromCodePoint(0x1b)}\[(?:1|2|22|3[12346]|39)?m|${UNSAFE_CHAR_RE.source}`,
  'gu',
);

/**
 * Whether `text` holds a character that could rewrite or hide terminal output.
 * @param text - Any text bound for the terminal.
 */
export function hasUnsafeChar(text: string): boolean {
  return UNSAFE_CHAR_RE.test(text);
}

/**
 * `text` with each unsafe character, newline included, written as a `\uXXXX`
 * escape. JSON text stays valid; in a raw path or message a literal `\uXXXX`
 * reads the same as an escaped character.
 * @param text - JSON text, a path or a message bound for the terminal.
 */
export function escapeUnsafe(text: string): string {
  const escape = (u: string): string =>
    String.raw`\u${Number(u.codePointAt(0)).toString(16).padStart(4, '0')}`;
  return text.replace(UNSAFE_CHARS_RE, (c) => c.split('').map(escape).join(''));
}

/**
 * A whole composed message made safe to print: plain colors, line breaks and
 * tabs stay, every other unsafe character is escaped. A name inside the message
 * still needs `escapeUnsafe`, because a newline in it would pass.
 * @param message - The full text about to be printed.
 */
export function printable(message: string): string {
  return message
    .replaceAll('\r\n', '\n')
    .replace(PRINTED_RE, (m) => (m.length > 2 || m === '\n' || m === '\t' ? m : escapeUnsafe(m)));
}
