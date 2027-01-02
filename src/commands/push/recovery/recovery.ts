/**
 * Push-time interactive recovery menu for gitleaks findings. When `nomad push`
 * detects secrets in the staged tree and the process is running on a real TTY,
 * `resolveLeakFindings` presents a per-finding Redact / Allow / Drop / Skip
 * menu (default Skip), applies each resolved action, then re-stages and
 * re-scans. The push proceeds only when zero findings remain unresolved.
 *
 * Non-TTY contexts (CI, piped input, a Claude Code session) abort with a `NomadFatal`:
 * the `buildSessionAwareFatal` body, then each finding with the command that allows it
 * (`commands/push/recovery/findings-list.ts`).
 *
 * `--redact-all` bypasses the prompt and redacts every real finding in batch
 * without requiring a TTY.
 *
 * Action helpers and per-finding dispatch live in
 * `commands/push/recovery/actions.ts`; the `--redact-all` batch half lives in
 * `commands/push/recovery/redact-all.ts`, keeping all three modules under the
 * 220-line advisory cap.
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

import type { PathMap } from '../../../core/config.ts';
import { repoHome } from '../../../core/config.ts';
import {
  type FindingAction,
  type PromptFn,
  allowAllFindings,
  allowFindingsByRule,
  collectActions,
  dispatchActions,
  findingKey,
  onlyDropped,
} from './actions.ts';
import { noteScanned } from './allow-gate.ts';
import { redactBlocker } from './by-hand.ts';
import { assertNoCopies, notingScan, withCopies } from './copies-left.ts';
import { type StoppedAfter, withFindings } from './findings-list.ts';
import { assertNoHiddenCopies } from './hidden.ts';
import { stageAll } from '../../held-files.ts';
import { scanOnce } from '../../redact/hidden.ts';
import { redactAllFindings } from './redact-all.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { scanFile } from '../gitleaks.scan.ts';
import { buildSessionAwareFatal, partitionFindings } from '../gitleaks.ts';
import type { LeakVerdict } from '../leak-verdict.ts';
import { NomadFatal, log } from '../../../core/utils.ts';
import { isTTY } from '../../../core/tty.ts';
import type { Rewrites } from '../../../sync/remap.base.ts';
import { withSpinner } from '../../../render/spinner.ts';

export type { FindingAction };

/**
 * Dependency injection object for `resolveLeakFindings`. Provides seams for
 * the prompt loop, the re-scan, the clock, and the TTY check so tests can
 * drive the interactive flow without a real terminal.
 */
export type RecoveryDeps = {
  /** Override TTY detection (default: `isTTY()`). */
  isTTYCheck?: () => boolean;
  /** Override `scanPushVerdict` for the post-action re-scan (receives the resolved repo root). */
  scanVerdict?: (repo: string) => LeakVerdict;
  /** Injectable clock for live-session detection (default: `Date.now`). */
  nowMs?: () => number;
  /** When true, redact all findings without prompting; no TTY required. */
  redactAll?: boolean;
  /** When true, allow (append to .gitleaksignore) all findings without prompting; no TTY required. */
  allowAll?: boolean;
  /** When set, allow only findings whose RuleID matches this value; no TTY required. */
  allowRule?: string;
  /** Injectable prompt factory for tests (default: real readline). */
  makePrompt?: () => PromptFn;
  /** Injectable single-file scan for redaction (default: `scanFile`). */
  scan?: ScanFn;
  /** Collects the local session files Redact rewrites. */
  rewrites?: Rewrites;
  /** Injectable legend printer for tests (default: `printRecoveryLegend`). */
  printLegend?: () => void;
};

/**
 * True when any value in the actions map is `'skip'`, meaning at least one
 * finding was left unresolved. Pure, no I/O.
 *
 * @param actions Per-finding action map keyed by `findingKey`.
 * @returns True when at least one action is `'skip'`.
 */
export function hasUnresolved(actions: Map<string, FindingAction>): boolean {
  for (const action of actions.values()) {
    if (action === 'skip') return true;
  }
  return false;
}

/**
 * Print a one-time action legend to stdout before the interactive menu loop.
 * Called exactly once on the TTY path; never called on non-TTY or --redact-all.
 *
 * @param print Output sink (default: `console.log`). Injectable for tests.
 */
export function printRecoveryLegend(print: (line: string) => void = console.log): void {
  print('');
  print('Recovery actions:');
  print('  Redact       - scrub the secret from your local file, push the cleaned copy');
  print('  Allow        - mark as false positive (adds a .gitleaksignore fingerprint), push as-is');
  print('  Drop session - exclude this session from this push (local transcript kept, running');
  print('                 session is not stopped)');
  print('  Skip         - leave unresolved (the push aborts)');
  print('');
}

/**
 * Re-stage the working tree and run the scan verdict behind a progress line.
 *
 * @param scanVerdict Injectable scan function (receives the resolved repo root).
 * @param repo Repository root path for the re-stage, without held files, and the re-scan.
 * @returns The verdict from the re-scan, untouched.
 */
function restageAndScan(scanVerdict: (repo: string) => LeakVerdict, repo: string): LeakVerdict {
  return withSpinner('Re-scanning for secrets', (sp) => {
    stageAll(repo);
    const verdict = scanVerdict(repo);
    // A leak with no findings means the scan crashed, so show no check mark.
    if (verdict.leak && verdict.findings.length === 0) sp.stop();
    return verdict;
  });
}

/**
 * Re-stage the working tree and run the scan verdict. Throws `NomadFatal` when
 * the re-scan still reports a leak; returns the clean verdict otherwise. Used by
 * all non-interactive resolution modes (`--redact-all`, `--allow-all`,
 * `--allow <rule>`) so the re-stage + re-scan sequence is not duplicated.
 *
 * @param scanVerdict Injectable scan function (receives the resolved repo root).
 * @param repoHome Repository root path for the re-stage, without held files, and the re-scan.
 * @param stopped Builds the error for a verdict that still reports a leak.
 * @returns The clean `LeakVerdict` after re-staging and re-scanning.
 */
function applyThenRescan(
  scanVerdict: (repo: string) => LeakVerdict,
  repoHome: string,
  stopped: (next: LeakVerdict) => Error,
): LeakVerdict {
  const next = restageAndScan(scanVerdict, repoHome);
  if (next.leak) throw stopped(next);
  return next;
}

/**
 * Snapshot `.gitleaksignore`, run `append` (which writes the allow entries),
 * then re-stage and re-scan via {@link applyThenRescan}. When the re-scan still
 * reports a leak the push aborts; the eagerly-written allow entries are rolled
 * back to the pre-append state so an aborted push leaves no allowlist lines in
 * the working tree (the secret was held back AND nothing the user did not
 * confirm is committed by a later push). Used by the `--allow-all` and
 * `--allow <rule>` paths.
 *
 * @param append Writes the allow fingerprints for the chosen mode.
 * @param scanVerdict Injectable scan function (receives the resolved repo root).
 * @param repoHome Repository root path for the ignore file and the re-stage.
 * @param stopped Builds the error for a verdict that still reports a leak.
 * @returns The clean `LeakVerdict` after re-staging and re-scanning.
 */
function allowThenRescan(
  append: () => void,
  scanVerdict: (repo: string) => LeakVerdict,
  repoHome: string,
  stopped: (next: LeakVerdict) => Error,
): LeakVerdict {
  const ignPath = join(repoHome, '.gitleaksignore');
  // Snapshot atomically: a read failure (missing file) means there is nothing
  // to restore, avoiding an existsSync check-then-read race on the file.
  let before: string | null;
  try {
    before = readFileSync(ignPath, 'utf8');
  } catch {
    before = null;
  }
  append();
  try {
    return applyThenRescan(scanVerdict, repoHome, stopped);
  } catch (err) {
    if (before === null) rmSync(ignPath, { force: true });
    else writeFileSync(ignPath, before, 'utf8');
    throw err;
  }
}

/**
 * Build the `NomadFatal` for an unresolved-leak abort. The single constructor
 * for this abort, shared by the non-TTY arm, the empty-findings guard, and the
 * `commitAndPush` backstop, so the `recovery ?? fallback` branch exists in
 * exactly one covered place.
 *
 * @param recovery The verdict's `recovery` body, or `null` when the verdict
 *   carries no recovery text.
 * @returns A `NomadFatal` with `code: EXIT.LEAK_BLOCKED`. Callers must `throw`
 *   the returned value themselves so TypeScript's control-flow analysis still
 *   sees the throw at the call site.
 */
export function leakBlockedFatal(recovery: string | null): InstanceType<typeof NomadFatal> {
  return new NomadFatal(recovery ?? 'gitleaks detected secrets', { code: EXIT.LEAK_BLOCKED });
}

/** Build the real-TTY readline-based prompt function (one interface per call). */
function makeRealPrompt(): PromptFn {
  return async (prompt: string) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    try {
      return await rl.question(prompt);
    } finally {
      rl.close();
    }
  };
}

/**
 * Resolve the findings as {@link recoverFromLeak} does, then look for the values Redact found in the
 * other files of the push: a copy that gitleaks does not see stops the push, or is added to the
 * message when it stopped for something else.
 *
 * @param verdict The current leak verdict from `scanPushVerdict`.
 * @param ts Backup timestamp created at the start of this push run.
 * @param map Parsed `path-map.json` for session path resolution.
 * @param deps Optional dependency overrides for testing.
 * @returns The final clean `LeakVerdict` after all findings are resolved.
 */
export async function resolveLeakFindings(
  verdict: LeakVerdict,
  ts: string,
  map: PathMap,
  deps: RecoveryDeps = {},
): Promise<LeakVerdict> {
  const redacted = new Map<string, Finding>();
  const once = scanOnce(deps.scan ?? scanFile);
  const scan = notingScan(once.scan, redacted);
  let clean: LeakVerdict;
  try {
    clean = await recoverFromLeak(verdict, ts, map, { ...deps, scan, look: once.look });
  } catch (err) {
    throw withCopies(err, repoHome(), map, [...redacted.values()]);
  }
  assertNoCopies(repoHome(), map, [...redacted.values()]);
  return clean;
}

/**
 * Resolve the gitleaks findings from `verdict` interactively (TTY path) or
 * via `--redact-all` (non-interactive batch path). On a non-TTY context with
 * no `--redact-all` flag, throws `NomadFatal` with the recovery body and the list
 * of findings.
 *
 * The TTY flow prompts once per finding with R/A/D/S (default Skip on empty
 * input), collects all actions, dispatches them, then re-stages via
 * `stageAll`, which leaves held files out, and re-scans. If the re-scan still has findings the menu loops
 * on the new set. If any finding remains Skipped after triage, throws the
 * session-aware FATAL so the push aborts with the same non-zero exit.
 *
 * @param verdict The current leak verdict from `scanPushVerdict`.
 * @param ts Backup timestamp created at the start of this push run.
 * @param map Parsed `path-map.json` for session path resolution.
 * @param deps The single-file scan, `look` for the check before Redact, and optional dependency overrides for testing.
 * @returns The final clean `LeakVerdict` after all findings are resolved.
 */
async function recoverFromLeak(
  verdict: LeakVerdict,
  ts: string,
  map: PathMap,
  deps: RecoveryDeps & { scan: ScanFn; look: ScanFn },
): Promise<LeakVerdict> {
  const {
    isTTYCheck = isTTY,
    nowMs = Date.now,
    redactAll = false,
    allowAll = false,
    allowRule,
    makePrompt: makePromptFn = makeRealPrompt,
    scan,
    look,
    rewrites,
    printLegend = printRecoveryLegend,
  } = deps;

  const scanVerdict = deps.scanVerdict ?? (await import('../leak-verdict.ts')).scanPushVerdict;
  // Resolve roots once per command invocation to avoid a time-of-check/
  // time-of-use race: resolving twice could observe a different filesystem
  // state between the check and the use.
  const repo = repoHome();

  let current = verdict;
  const stoppedAfter = (after: StoppedAfter, found: LeakVerdict): Error =>
    leakBlockedFatal(withFindings(found, map, repo, nowMs, after));
  // The entries are taken back, so list what was there before them, unless the scan failed.
  const allowStopped = (next: LeakVerdict): Error =>
    next.findings.length === 0 ? leakBlockedFatal(next.recovery) : stoppedAfter('allow', verdict);

  if (redactAll) {
    redactAllFindings(current.findings, ts, map, nowMs, scan, rewrites, () =>
      assertNoHiddenCopies(current.findings, current.findings, map, look),
    );
    return applyThenRescan(scanVerdict, repo, (next) => stoppedAfter('redact', next));
  }

  if (allowAll) {
    return allowThenRescan(
      () => allowAllFindings(current.findings, repo),
      scanVerdict,
      repo,
      allowStopped,
    );
  }

  if (allowRule !== undefined) {
    return allowThenRescan(
      () => {
        const matched = allowFindingsByRule(current.findings, allowRule, repo);
        if (matched === 0) log(`no findings matched rule ${allowRule}; re-scanning`);
      },
      scanVerdict,
      repo,
      allowStopped,
    );
  }

  if (!isTTYCheck()) {
    // A scan crash yields a leak verdict with no findings; every unresolved-leak
    // path aborts here.
    throw stoppedAfter('scan', current);
  }

  // A leak:true verdict with zero findings means the scan did not complete
  // (e.g. a crashed gitleaks subprocess or an unparseable report). There is
  // nothing for the user to triage in that case, so abort before the prompt
  // and legend are ever constructed rather than falling through to a caller
  // that would treat the returned verdict as clean.
  if (current.leak && current.findings.length === 0) {
    throw leakBlockedFatal(current.recovery);
  }

  const prompt = makePromptFn();
  printLegend();

  while (current.leak && current.findings.length > 0) {
    const changedFiles = noteScanned(repo);
    const actions = await collectActions(current.findings, prompt, undefined, (f) =>
      redactBlocker(f, map),
    );

    if (hasUnresolved(actions)) {
      // collectActions populates an entry for every finding, so `get` never
      // returns undefined here; an explicit `=== 'skip'` needs no default.
      const unresolved = current.findings.filter((f) => actions.get(findingKey(f)) === 'skip');
      const { bySession, other } = partitionFindings(unresolved);
      throw new NomadFatal(buildSessionAwareFatal(bySession, other, false), {
        code: EXIT.LEAK_BLOCKED,
      });
    }

    // Before any choice is carried out: nothing can be looked up in what a Drop takes out.
    const toRedact = current.findings.filter((f) => actions.get(findingKey(f)) === 'redact');
    const dropped = onlyDropped(current.findings, actions);
    assertNoHiddenCopies(toRedact, current.findings, map, look, dropped);
    const opts = { ts, map, nowMs, repo, scan, rewrites, changedFiles };
    dispatchActions(current.findings, actions, opts);
    current = restageAndScan(scanVerdict, repo);
  }
  // The post-action re-scan above can itself crash, yielding another leak
  // verdict with zero findings. That shape exits the loop condition rather
  // than re-entering it, so without this the function would return a leaking
  // verdict to a caller. Re-assert the invariant on the way out: this function
  // never returns a verdict that still reports a leak.
  if (current.leak) throw leakBlockedFatal(current.recovery);
  return current;
}
