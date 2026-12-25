/**
 * The one shared answer to "what is at this path", used everywhere a caller
 * needs to tell absent apart from a broken pointer apart from a genuine stat
 * failure. Three surfaces in this codebase (doctor, `nomad adopt`, and the
 * win32 push mirror) answered this question with two different probes and
 * disagreed on exactly one state: a symlink whose target does not resolve.
 * This leaf exists so a fourth call site never repeats that disagreement.
 *
 * Dependency-free leaf module, mirroring `config.never-sync.ts`,
 * `exit-codes.ts` and `user-abort.ts`: zero imports, safe for any other
 * module to import without creating a cycle.
 */
import { lstatSync, statSync, type Stats } from 'node:fs';

/**
 * The four states a path can be in, distinguishing "nothing here" from
 * "something here, but the wrong kind of something" without following a
 * symlink until it is safe to.
 *
 * A `type` alias rather than an enum: `erasableSyntaxOnly` forbids real
 * TypeScript enums, and every existing classifier in this codebase
 * (`NameClass` in `commands.eject.ts`) already uses a string-literal union
 * for the same reason.
 */
export type PresenceState = 'absent' | 'resolves' | 'dangling' | 'unknown';

/**
 * The errnos that mean nothing can be at the path, so `absent` is the honest
 * answer rather than the present-but-unknown fallback.
 *
 * `throwIfNoEntry: false` already suppresses the plain missing-entry case, so
 * `ENOENT` is here only for a caller that reaches this set some other way.
 * `ENOTDIR` (a component of the path is a regular file, so `shared/` is not a
 * directory at all) and `ENAMETOOLONG` (a configured shared name over the
 * platform limit) both throw, and both mean the entry cannot exist. Folding
 * them into `unknown` would tell a user to remove or restore something that
 * is not there, which is an instruction they cannot follow.
 *
 * `ELOOP` is deliberately absent: a symlink loop means an entry IS there, it
 * just cannot be followed, which is exactly the state `unknown` describes.
 *
 * The same three codes carry the same meaning for the follow probe in
 * {@link classifyPresence}, one level further out: there the entry itself is
 * known to exist, so "nothing can be at the target" means `dangling` rather
 * than `absent`. One set, because the question ("could anything be there at
 * all?") is the same one in both places.
 */
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);

/**
 * Classify what is at `p`, without following a symlink further than needed
 * to tell the four states apart.
 *
 * Follows `classifyName`'s idiom in `commands.eject.ts`: `lstatSync` first
 * (so a symlink is detected as an entry even when its target is gone), then a
 * following `statSync` decides whether that entry resolves.
 *
 * The follow probe is `statSync` rather than `existsSync` for the same reason
 * the first probe dispatches on errno: `existsSync` answers `false` for EVERY
 * failure, so a target that exists but cannot be reached (`EACCES` on a
 * directory along its path, `ELOOP` on a symlink cycle) read as a broken
 * pointer, and the three surfaces then told the user to remove the entry or
 * restore what it points at, neither of which is the problem. Only the codes
 * that mean nothing can be at the target report `dangling`; every other
 * failure is `unknown`, which is the state whose wording claims nothing about
 * where the pointer leads.
 *
 * The `unknown` fallback is deliberate and is the opposite direction from the
 * `lexists` copies already in this codebase (`commands.adopt.recover.ts`,
 * `commands.eject.ts`), which fold every thrown error, including a genuine
 * permissions failure, into "absent". A path that cannot be stat-ed for any
 * reason OTHER than not existing is reported present-but-unknown here,
 * matching `presentAt`'s fallback direction in `links.mirror.ts`: guessing
 * absent would hand a caller a claim it cannot support, and at the push
 * boundary specifically, guessing absent is exactly what lets an unreadable
 * entry vanish from a mirror pass without a word.
 *
 * The thrown error is dispatched on its errno rather than folded wholesale,
 * matching what the doctor reporters already do with their own stat errors:
 * see {@link ABSENT_CODES} for the codes that mean nothing can be there and
 * therefore report `absent` instead.
 *
 * @param p - Absolute path to probe.
 * @returns The classified state; see {@link PresenceState}.
 */
export function classifyPresence(p: string): PresenceState {
  let stat;
  try {
    stat = lstatSync(p, { throwIfNoEntry: false });
  } catch (err) {
    return ABSENT_CODES.has(String((err as NodeJS.ErrnoException).code)) ? 'absent' : 'unknown';
  }
  if (stat === undefined) return 'absent';
  try {
    statSync(p);
  } catch (err) {
    return ABSENT_CODES.has(String((err as NodeJS.ErrnoException).code)) ? 'dangling' : 'unknown';
  }
  return 'resolves';
}

/**
 * True for the two states a caller cannot safely treat as either "nothing to
 * do" (`absent`) or "use it normally" (`resolves`): a dangling pointer, and a
 * path that could not be classified at all. Extracted as its own named
 * predicate, rather than inlined as `state === 'dangling' || state ===
 * 'unknown'` at each call site, so both operands are exercised in one place
 * ({@link ../fs-presence.test.ts}) instead of partially at every consumer,
 * which is what a 100% patch-coverage gate needs from a disjunction reused
 * across several files.
 *
 * @param state - A {@link PresenceState} returned by {@link classifyPresence}.
 * @returns `true` when the state is `dangling` or `unknown`.
 */
export function isUnusableTarget(state: PresenceState): boolean {
  return state === 'dangling' || state === 'unknown';
}

/**
 * Whether anything occupies `p` at all, without following a symlink to
 * decide. `false` only for `absent`; `true` for a resolving entry, a
 * dangling symlink, and a path that could not be classified (the
 * present-but-unknown fallback described on {@link classifyPresence}).
 *
 * @param p - Absolute path to probe.
 * @returns `true` unless `classifyPresence(p)` is `absent`.
 */
export function lexists(p: string): boolean {
  return classifyPresence(p) !== 'absent';
}

/** `statSync`, or `undefined` for what cannot be followed, a link to itself included. */
export function statIfReachable(p: string): Stats | undefined {
  try {
    return statSync(p);
  } catch {
    return undefined;
  }
}
