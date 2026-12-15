/**
 * Strip `user:password@` (or `user@`) from every `scheme://` URL in `text`, so
 * a credential embedded in a remote URL never reaches the terminal. Cuts up to
 * the last `@` before whitespace or a quote, because git echoes a password with
 * a raw `/` or `@` as typed. scp-style `git@host:path` is left alone.
 */
export function stripUserinfo(text: string): string {
  return text.replace(/:\/\/[^\s'"]*@/g, '://');
}
