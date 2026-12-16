import { extractFlagValue, REJECT, type TokenResult } from './dispatch.helpers.ts';

/** Parsed result from {@link parseInitArgs}. */
export type InitArgs = {
  /** True when `--snapshot` was present. */
  snapshot: boolean;
  /** True when `--keep-actions` was present. */
  keepActions: boolean;
  /** Optional repo name supplied via `--repo <name>`. */
  repoName: string | undefined;
  /** Optional Git remote URL supplied via `--remote <url>`. */
  remoteUrl: string | undefined;
};

/** Internal state threaded through the parseInitArgs loop. */
type InitParseState = {
  snapshot: boolean;
  keepActions: boolean;
  repoName: string | undefined;
  remoteUrl: string | undefined;
  sawSnapshot: boolean;
  sawKeepActions: boolean;
  sawRepo: boolean;
  sawRemote: boolean;
};

/**
 * Apply a `--flag <value>` pair: rejects a duplicate or a missing value,
 * otherwise hands the value to `set` and advances past both tokens.
 */
function applyInitValue(
  argv: string[],
  i: number,
  seen: boolean,
  set: (value: string) => void,
): TokenResult {
  if (seen) return REJECT;
  const val = extractFlagValue(argv, i);
  if (val === null) return REJECT;
  set(val);
  return { ok: true, advance: 2 };
}

/**
 * Apply one token from the init argv to the parse state. Returns `true` on
 * success or `false` when the token is invalid (unknown flag, duplicate, or
 * `--repo` or `--remote` with no valid value). Advances `i` by mutation via the
 * returned increment: 1 for boolean flags, 2 for `--repo`/`--remote <value>`.
 */
function applyInitToken(argv: string[], i: number, st: InitParseState): TokenResult {
  const token = argv[i];
  if (token === '--snapshot') {
    if (st.sawSnapshot) return REJECT;
    st.sawSnapshot = true;
    st.snapshot = true;
    return { ok: true, advance: 1 };
  }
  if (token === '--keep-actions') {
    if (st.sawKeepActions) return REJECT;
    st.sawKeepActions = true;
    st.keepActions = true;
    return { ok: true, advance: 1 };
  }
  if (token === '--repo') {
    const r = applyInitValue(argv, i, st.sawRepo, (v) => (st.repoName = v));
    st.sawRepo = true;
    return r;
  }
  if (token === '--remote') {
    const r = applyInitValue(argv, i, st.sawRemote, (v) => (st.remoteUrl = v));
    st.sawRemote = true;
    return r;
  }
  return REJECT;
}

/**
 * Argv parser for
 * `nomad init [--snapshot] [--keep-actions] [--repo <name> | --remote <url>]`.
 *
 * Handles boolean `--snapshot` and `--keep-actions` flags plus the optional
 * value-bearing `--repo <name>` and `--remote <url>`. Returns `null` on any
 * parse error: unknown flag, duplicate flag, a value-bearing flag with no
 * value or whose value starts with `--`, or `--repo` combined with `--remote`
 * (`--repo` names a GitHub repo to create, `--remote` skips GitHub).
 *
 * @param argv The full process argv array (parsing starts at index 3).
 * @returns Parsed init arguments, or `null` on any parse error.
 */
export function parseInitArgs(argv: string[]): InitArgs | null {
  const st: InitParseState = {
    snapshot: false,
    keepActions: false,
    repoName: undefined,
    remoteUrl: undefined,
    sawSnapshot: false,
    sawKeepActions: false,
    sawRepo: false,
    sawRemote: false,
  };
  let i = 3;
  while (i < argv.length) {
    const { ok, advance } = applyInitToken(argv, i, st);
    if (!ok) return null;
    i += advance;
  }
  if (st.sawRepo && st.sawRemote) return null;
  return {
    snapshot: st.snapshot,
    keepActions: st.keepActions,
    repoName: st.repoName,
    remoteUrl: st.remoteUrl,
  };
}

/** Parsed result from {@link parseRedactArgs}. */
export type RedactArgs = {
  /** Validated session id. */
  id: string;
  /** Optional gitleaks rule id filter passed via `--rule <id>`. */
  rule: string | undefined;
  /** True when `--dry-run` was present. */
  dryRun: boolean;
};

/**
 * Argv parser for `nomad redact <session-id> [--rule <rule-id>] [--dry-run]`.
 *
 * Handles a required positional id at argv[3], an optional boolean
 * `--dry-run`, and an optional `--rule <value>` that consumes the next token.
 * Returns `null` on any parse error: missing id, id failing the validation
 * regex, unknown flag, `--rule` with no value or a value that looks like
 * another flag, or a repeated flag.
 *
 * The id regex (`/^\w[\w-]{0,127}$/`) mirrors the `drop-session` arm: the
 * leading `\w` prevents leading-dash ids so `nomad redact --bogus` shows
 * usage rather than passing an invalid id to `cmdRedact`.
 *
 * @param argv The full process argv array (parsing starts at index 3).
 * @returns Parsed redact arguments, or `null` on any parse error.
 */
export function parseRedactArgs(argv: string[]): RedactArgs | null {
  const id = argv[3];
  if (typeof id !== 'string' || !/^\w[\w-]{0,127}$/.test(id)) {
    return null;
  }
  let rule: string | undefined;
  let dryRun = false;
  let sawRule = false;
  let sawDryRun = false;
  let i = 4;
  while (i < argv.length) {
    const token = argv[i];
    if (token === '--dry-run') {
      if (sawDryRun) return null;
      sawDryRun = true;
      dryRun = true;
      i++;
    } else if (token === '--rule') {
      if (sawRule) return null;
      sawRule = true;
      const val = extractFlagValue(argv, i);
      if (val === null) return null;
      rule = val;
      i += 2;
    } else {
      return null;
    }
  }
  return { id, rule, dryRun };
}
