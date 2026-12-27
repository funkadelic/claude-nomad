/**
 * Looks for copies that a redaction would leave behind unseen, before it changes anything. Once the
 * text that gitleaks does see is gone, nothing would stop a push from sending such a copy.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { hitsIn, type Hit, notAllowed, plainForms } from './copies.ts';
import { applyRedactions, type RedactFinding, secretOf } from './core.ts';
import { storedForms } from './stored.ts';
import type { DirtyFile } from './subtree.ts';
import { unsentFiles } from './unsent.ts';
import { repoHome } from '../../core/config.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { die } from '../../core/utils.ts';
import type { Finding, ScanFn } from '../push/gitleaks.scan.ts';

/** A file that a push can send. */
export type Place = {
  path: string;
  /** Repo path push stages it at. */
  stagedRel: string;
  /** Whether Redact is to rewrite it. */
  isRedacted: boolean;
  /** Whether push asks about a finding in it (default: about all). */
  isAsked?: (f: Finding) => boolean;
};

/** A file with hidden copies. */
export type Hidden = Pick<Place, 'path' | 'stagedRel'> &
  DirtyFile & {
    /** Whether the copies are in a commit that was not sent yet, not in the file. */
    isUnsent: boolean;
    /** Fingerprints of the findings that have the same secrets. */
    seenAs: string[];
  };

/**
 * Split a scan in two, so that a file is not scanned again when it is redacted right after the check:
 * `look` always scans, and `scan` uses up what `look` found for the same content. Not for a text that
 * is not in the file yet: once it is, it is scanned again.
 */
export function scanOnce(real: ScanFn): { look: ScanFn; scan: ScanFn } {
  const kept = new Map<string, Finding[] | null>();
  const keyOf = (path: string, stagedRel?: string): string | undefined => {
    try {
      const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
      return `${path}\0${stagedRel}\0${hash}`;
    } catch {
      return undefined;
    }
  };
  return {
    look: (path, opts) => {
      const key = opts?.content === undefined ? keyOf(path, opts?.stagedRel) : undefined;
      const found = real(path, opts);
      if (key !== undefined) kept.set(key, found);
      return found;
    },
    scan: (path, opts) => {
      const key = kept.size === 0 ? undefined : keyOf(path, opts?.stagedRel);
      const found = key === undefined ? undefined : kept.get(key);
      if (key === undefined || found === undefined) return real(path, opts);
      kept.delete(key);
      return found;
    },
  };
}

/** How gitleaks read a secret; `other` for what cannot be matched to a copy found here. */
function encodingOf({ Tags = [] }: Finding): string | undefined {
  const kinds = Tags.filter((tag) => tag.startsWith('decoded:'));
  if (kinds.length === 0) return undefined;
  const isOnce = kinds.length === 1 && Tags.includes('decode-depth:1');
  return isOnce ? kinds[0].slice('decoded:'.length) : 'other';
}

/** Whether `f` is about text on `line`. Its first line can be the one with the name of the key. */
function isOnLine(f: Finding, line: number): boolean {
  if (encodingOf(f) !== undefined) return f.StartLine <= line && line <= (f.EndLine ?? f.StartLine);
  const before = f.Match.slice(0, Math.max(0, f.Match.indexOf(secretOf(f))));
  return line === f.StartLine + before.split('\n').length - 1;
}

/**
 * Whether `f` is a plain secret reported once more as decoded, which gitleaks does when encoded text
 * comes right after it.
 */
const isRepeat = (f: Finding, seen: readonly Finding[]): boolean =>
  encodingOf(f) !== undefined &&
  seen.some(
    (p) =>
      encodingOf(p) === undefined &&
      p.RuleID === f.RuleID &&
      p.StartLine === f.StartLine &&
      p.StartColumn === f.StartColumn &&
      secretOf(p) === secretOf(f),
  );

/**
 * How many copies like `hit` gitleaks reports on its line. A second rule reports the same ones. A
 * copy of an encoded text counts as reported when gitleaks finds a secret by decoding it.
 */
function timesSeen(hit: Hit, seen: readonly Finding[]): number {
  const value = secretOf(hit);
  const forms = plainForms(value);
  const isSame = (f: Finding): boolean => {
    const encoding = encodingOf(f);
    if (encoding === hit.Encoding) return forms.has(secretOf(f));
    return hit.Encoding === undefined && hitsIn(value, [f]).some((h) => h.Encoding === encoding);
  };
  const times = new Map<string, number>();
  for (const f of seen) {
    if (!isOnLine(f, hit.StartLine) || !isSame(f) || isRepeat(f, seen)) continue;
    times.set(f.RuleID, (times.get(f.RuleID) ?? 0) + 1);
  }
  return Math.max(0, ...times.values());
}

/**
 * What a redaction takes out of a file: the findings of `rule`, and those that go with them because
 * they are the same text read in another way.
 */
function targetsIn(own: readonly Finding[], after: string, rule: string | undefined): Finding[] {
  const lines = new Set(own.filter((f) => f.RuleID === rule).map((f) => f.StartLine));
  return own.filter(
    (f) =>
      rule === undefined ||
      f.RuleID === rule ||
      (lines.has(f.StartLine) && !after.includes(f.Match)),
  );
}

/**
 * The copies of the secrets to redact that would stay, and that gitleaks does not see. Changes nothing.
 *
 * @param places The files to redact, and the others that can hold a copy.
 * @param scan Scan function that reports real values.
 * @param opts.rule The only rule to redact, if there is one.
 * @param opts.others More files that can hold a copy, listed only when there is something to redact.
 * @returns The files with such copies, those in commits that were not sent yet last.
 * @throws When a file or commit cannot be read or scanned.
 */
export function hiddenCopies(
  places: readonly Place[],
  scan: ScanFn,
  { rule, others = () => [] }: { rule?: string; others?: () => readonly Place[] } = {},
): Hidden[] {
  const read = (path: string): string => readFileSync(path, 'utf8');
  const targets: Finding[] = [];
  // The files to redact as they would be afterwards.
  const known = new Map<Place, string>();
  for (const place of places.filter((p) => p.isRedacted)) {
    const { path, stagedRel } = place;
    const own = scan(path, { stagedRel });
    // With `scanOnce`, Redact sees that it failed too, and leaves the file as it is.
    if (own === null) known.set(place, read(path));
    if (own === null || own.length === 0) continue;
    const mine = own.filter((f) => rule === undefined || f.RuleID === rule);
    const after = applyRedactions(read(path), mine, path.endsWith('.jsonl'));
    targets.push(...targetsIn(own, after, rule));
    known.set(place, after);
  }
  if (targets.length === 0) return [];
  const hiddenIn = (
    { path, stagedRel }: Pick<Place, 'path' | 'stagedRel'>,
    hidden: readonly RedactFinding[],
    bytes: Buffer,
    isUnsent: boolean,
  ): Hidden[] => {
    const findings = hidden.length === 0 ? [] : notAllowed(hidden, bytes, stagedRel);
    if (findings.length === 0) return [];
    const values = new Set(findings.map(secretOf));
    const seenAs = targets.filter((t) => values.has(secretOf(t))).map((t) => t.Fingerprint);
    return [{ path, stagedRel, findings, isUnsent, seenAs: [...new Set(seenAs)] }];
  };
  const lookIn = (place: Place, text: string, content: string | undefined): Hidden[] => {
    const { path, stagedRel, isAsked = () => true } = place;
    const hits = hitsIn(text, targets);
    if (hits.length === 0) return [];
    // What gitleaks reports for a copy depends on the text around it, so scan the text as it would be.
    const seen = scan(path, { stagedRel, content });
    if (seen === null) {
      const where = escapeUnsafe(path);
      return die(
        `gitleaks could not scan ${where} for copies of the secrets. Nothing was changed. Try again, or remove the copy of the secret from it`,
      );
    }
    const asked = seen.filter(isAsked);
    const hidden = hits.filter((hit) => hit.times > timesSeen(hit, asked));
    return hiddenIn(place, hidden, Buffer.from(text), false);
  };
  const all = [...places, ...others()];
  const nameOf = ({ stagedRel }: Place): string => stagedRel.replaceAll('\\', '/');
  const storedAs = storedForms(repoHome(), all.map(nameOf));
  const inFiles = all.flatMap((place) => {
    const after = known.get(place);
    const bytes = after === undefined ? readFileSync(place.path) : Buffer.from(after);
    const onDisk = lookIn(place, bytes.toString(), after);
    const stored = onDisk.length > 0 ? undefined : storedAs(nameOf(place), bytes);
    return stored === undefined ? onDisk : lookIn(place, stored, stored);
  });
  // Nothing scans these commits again, so in them every copy counts.
  const inCommits: Hidden[] = [];
  unsentFiles(repoHome(), (file, bytes) =>
    inCommits.push(...hiddenIn(file, hitsIn(bytes.toString(), targets), bytes, true)),
  );
  return [...inFiles, ...inCommits];
}
