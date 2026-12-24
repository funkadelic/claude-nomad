/**
 * Decides which findings an Allow covers, for every scan.
 *
 * An entry in `.gitleaksignore` names a place (`file:rule:line`), so gitleaks would also hide a
 * different secret that lands there. nomad runs gitleaks without that file and applies it here: an
 * entry counts only while the text at its place is the text that was allowed. Anything that does not
 * match exactly leads to a question.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ALLOW_COMMENT, allowComment } from '../redact/core.ts';
import type { Finding } from './gitleaks.scan.ts';
import { repoExecOpts } from './gitleaks.stage.ts';

/**
 * Reads files by their path in the sync repo and calls `use` with each, one after the other. A file
 * that cannot be read is left out, so a finding in it is asked about.
 */
export type TextsOf = (files: string[], use: (file: string, text: Buffer) => void) => void;

/** A {@link TextsOf} that reads each file with `read`. */
export const textsFrom =
  (read: (file: string) => Buffer): TextsOf =>
  (files, use) => {
    for (const file of files) {
      try {
        use(file, read(file));
      } catch {
        // Left out.
      }
    }
  };

/** How much file content one git process returns, unless a single file is larger. */
const BATCH_BYTES = 64 * 1024 * 1024;

/**
 * The files of a git tree, or of the index, read by a few git processes for any number of files.
 *
 * @param repo - Repo root.
 * @param tree - `HEAD`, or `:0` for the index.
 */
export function textsInGit(repo: string, tree: string): TextsOf {
  const opts = { ...repoExecOpts(repo), maxBuffer: Infinity };
  const catFile = (mode: string, names: string[]): Buffer =>
    execFileSync('git', ['cat-file', mode], {
      ...opts,
      stdio: ['pipe', 'pipe', 'pipe'],
      input: names.map((name) => `${name}\n`).join(''),
    }) as Buffer;
  return (files, use) => {
    // git takes one name per line and drops a CR at its end, which would name another file.
    const names = files.filter((file) => !/[\r\n]/.test(file));
    if (names.length === 0) return;
    try {
      const found = catFile(
        '--batch-check',
        names.map((file) => `${tree}:${file}`),
      )
        .toString()
        .split('\n');
      const blobs = names.flatMap((file, i) => {
        const [, sha, size] = /^([0-9a-f]+) blob (\d+)$/.exec(found[i]) ?? [];
        return sha === undefined ? [] : [{ file, sha, size: Number(size) }];
      });
      while (blobs.length > 0) {
        let bytes = blobs[0].size;
        let count = 1;
        while (count < blobs.length && (bytes += blobs[count].size) <= BATCH_BYTES) count++;
        const batch = blobs.splice(0, count);
        const out = catFile(
          '--batch',
          batch.map((blob) => blob.sha),
        );
        // Each blob is a header line, its content and a line break.
        let at = 0;
        for (const { file, sha, size } of batch) {
          const header = `${sha} blob ${size}\n`;
          const start = at + header.length;
          at = start + size + 1;
          // Without this check, output that is cut short would give one file the text of another.
          if (out.toString('latin1', start - header.length, start) !== header) return;
          if (out.length < at) return;
          use(file, out.subarray(start, start + size));
        }
      }
    } catch {
      // git failed: the files not read yet are left out.
    }
  };
}

/** Hash of a finding's file, rule and lines (CRLF as LF), or `undefined` when the lines are not there. */
function hashOf(f: Finding, lines: string[]): string | undefined {
  // gitleaks leaves the end column at 0 when it did not find the last line of a match that ends a
  // file without a line break. Its end line is wrong then, so take the rest of the file.
  const end = f.EndColumn < 1 ? Infinity : (f.EndLine ?? Infinity);
  const text = lines.slice(Math.max(0, f.StartLine - 1), end);
  if (text.length === 0) return undefined;
  const hash = createHash('sha256').update(`${f.File}\0${f.RuleID}\0`);
  for (const line of text) hash.update(line.replace(/\r$/, ''), 'latin1').update('\n');
  return hash.digest('hex');
}

/** Read each file with a finding once. The lines are latin1, so no byte is lost. */
function eachWithLines(
  findings: Finding[],
  textsOf: TextsOf,
  use: (f: Finding, lines: string[]) => void,
): void {
  const byFile = new Map<string, Finding[]>();
  for (const f of findings) {
    const group = byFile.get(f.File);
    if (group === undefined) byFile.set(f.File, [f]);
    else group.push(f);
  }
  textsOf([...byFile.keys()], (file, text) => {
    const lines = text.toString('latin1').split('\n');
    byFile.get(file)?.forEach((f) => use(f, lines));
  });
}

/** The trimmed, nonempty lines of an ignore file, or none when it cannot be read: then every finding is asked about. */
function readRows(path: string): string[] {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .map((row) => row.trim())
      .filter((row) => row !== '');
  } catch {
    return [];
  }
}

/**
 * Whether a finding is on a comment line that nomad wrote, whose hash a rule for hex text can match.
 * The line must be the comment and nothing else, and its entry must be in the file, where a rule
 * that matches the entry still reports it. A secret of 64 hex digits put there on purpose is missed.
 */
function isOwnComment(f: Finding, lines: string[], rows: Set<string>): boolean {
  if (f.File !== '.gitleaksignore' || f.EndLine !== f.StartLine || f.EndColumn < 1) return false;
  const line = Buffer.from(lines[f.StartLine - 1] ?? '', 'latin1').toString();
  const entry = /^[0-9a-f]{64} (.+?)\r?$/.exec(line.slice(ALLOW_COMMENT.length))?.[1];
  return line.startsWith(ALLOW_COMMENT) && entry !== undefined && rows.has(entry);
}

/**
 * Leave out the findings that an entry covers, and note the text hash on the others.
 * An entry without a hash, from an older nomad or written by hand, counts while its text is what
 * HEAD of the sync repo has.
 *
 * @param findings - Findings of a scan that gitleaks ran without an ignore file.
 * @param repoDir - Folder with the `.gitleaksignore` to apply.
 * @param scanned - The text that was scanned.
 * @param head - HEAD of the sync repo.
 */
export function withoutAllowed(
  findings: Finding[],
  repoDir: string,
  scanned: TextsOf,
  head: TextsOf,
): Finding[] {
  const rows = new Set(readRows(join(repoDir, '.gitleaksignore')));
  const hashed = new Set(
    [...rows]
      .filter((row) => row.startsWith(ALLOW_COMMENT))
      .map((row) => row.slice(ALLOW_COMMENT.length).replace(/^\S* /, '')),
  );
  const hashes = new Map<Finding, string | undefined>();
  const covered = new Set<Finding>();
  const plain: Finding[] = [];
  eachWithLines(findings, scanned, (f, lines) => {
    const hash = hashOf(f, lines);
    hashes.set(f, hash);
    if (isOwnComment(f, lines, rows)) covered.add(f);
    if (hash === undefined || !rows.has(f.Fingerprint)) return;
    if (!hashed.has(f.Fingerprint)) plain.push(f);
    else if (rows.has(allowComment(hash, f.Fingerprint))) covered.add(f);
  });
  eachWithLines(plain, head, (f, lines) => {
    if (hashOf(f, lines) === hashes.get(f)) covered.add(f);
  });
  return findings.filter((f) => !covered.has(f)).map((f) => ({ ...f, TextHash: hashes.get(f) }));
}
