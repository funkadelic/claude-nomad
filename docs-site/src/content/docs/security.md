---
title: Security
description: Security policy, supported versions, vulnerability reporting, and accepted risks.
---

## Supported versions

Only the latest published release of `claude-nomad` on npm receives security fixes. Older versions
are not backported; upgrade with `npm i -g claude-nomad` (or `nomad update`) to stay current.

This is a single-maintainer project, so response to reports is best-effort with no service-level
agreement on triage or fix timelines.

## Reporting a vulnerability

Report suspected vulnerabilities privately through GitHub's "Report a vulnerability" form. The
link below always targets the public upstream repository, so your report reaches the maintainer
even when you are viewing this page from a fork or a local checkout:

<https://github.com/funkadelic/claude-nomad/security/advisories/new>

That opens a private advisory thread visible only to you and the maintainer, and it can escalate
to a published GHSA/CVE if warranted. Please do not open a public issue for a suspected
vulnerability.

## Threat model and accepted risks

Nomad assumes that you alone control the private Git repo it syncs through. If you share that repo,
or someone breaks into it, these become risks:

- **The secret scan's settings are in the sync repo.** Push and CI read `.gitleaks.toml`,
  `.gitleaks.overlay.toml` and `.gitleaksignore` from it. Anyone who can write to the repo can
  weaken or turn off the scan for all your machines, so guard write access as closely as the secrets
  themselves. Nomad checks the overlay for patterns that are too broad, but that only catches
  mistakes. Someone can still write a pattern that gets past it.

- **An allow entry has a hash of the lines you allowed.** Those lines are usually in the same repo,
  so the hash adds nothing for someone who can read it. If you allow a line and then redact it
  before the push goes through, the entry and its hash are sent, but not the text. The hash also
  stays in the Git history if you later remove the secret there. A long random token cannot be
  worked out from the hash, but a short password could be guessed. If you make the repo public,
  change every real secret that was ever in it.

- **`nomad update` installs from npm.** It runs `npm update -g claude-nomad`, so a compromised
  release or dependency could run code on your machine. That is the same trust you give any tool you
  install from npm.

- **Every machine trusts what it pulls.** Sessions, settings and shared directories from the repo
  are applied to `~/.claude/`. Nomad limits the damage: it checks the names and paths in
  `path-map.json` before it writes, and a symlink in the repo cannot make a pull write outside the
  project.

**Credential files are blocked by name** in shared folders and the extras you opt in:
`.claude.json`, `.credentials.json`, `settings.local.json`, `history.jsonl`, `stats-cache.json`,
`.env` files, `*.pem` and `*.key` files, `.netrc` and `.npmrc`. Upper and lower case, trailing dots
and trailing spaces make no difference. A project's own `.claude/` is checked against a longer list,
which also leaves out session transcripts and per-host state.

If only you can write to the repo, nobody can use the repo risks remotely. The npm risk does not
depend on the repo.

## Always push with nomad

The secret scan is part of `nomad push`, not a Git hook. **A plain `git push` from the sync repo
skips it** and can publish a secret that `nomad push` would have caught.

## Related reading

- [Quickstart: Privacy by default](/claude-nomad/quickstart/#privacy-by-default): why the repo must
  stay private, and why Actions are turned off.
- [How it works: What does NOT sync](/claude-nomad/how-it-works/#what-does-not-sync-deliberate-trade-offs)
- [Recovery flows: .gitleaks.toml allowlist policy](/claude-nomad/recovery/#gitleakstoml-allowlist-policy)
