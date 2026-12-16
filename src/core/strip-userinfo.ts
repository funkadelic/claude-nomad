/**
 * Strip `user:password@` (or `user@`) from every `scheme://` URL in `text`, so
 * a credential embedded in a remote URL never reaches the terminal. Cuts up to
 * the last `@` before whitespace, because git echoes a password with a raw `/`,
 * `@` or quote as typed. scp-style `git@host:path` is left alone.
 */
export function stripUserinfo(text: string): string {
  return text.replace(/\S+/g, (word) => stripUrlUserinfo(word));
}

/**
 * `stripUserinfo` for a string that is one URL and nothing else, so a quote or
 * space in the password cannot end the match. Always cuts at the last `@`: a
 * raw `/`, `?` or `#` in a password makes the real end of it ambiguous, and an
 * `@` in the path is rare, so this shortens that path rather than risk a leak.
 */
export function stripUrlUserinfo(url: string): string {
  const start = url.indexOf('://') + 3;
  const end = url.lastIndexOf('@') + 1;
  return start > 2 && end > start ? url.slice(0, start) + url.slice(end) : url;
}
