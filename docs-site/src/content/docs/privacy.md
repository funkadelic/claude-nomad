---
title: Privacy
description:
  What data the claude-nomad CLI and Claude Code plugin do (and do not) collect, store, and
  transmit.
---

claude-nomad runs entirely on machines you control and the private Git repository you configure. The
project operates no server, no backend, and no analytics, and the author receives no data about you,
your machine, or how you use the tool.

## What is never collected

- No telemetry, analytics, tracking, or usage metrics.
- No account, login, or identifier of any kind.
- The author and the project receive nothing about you or your Claude Code configuration.

## Where your data lives

Your Claude Code configuration and session transcripts sync only between your own machines and the
private Git repo you set up, on GitHub or any other Git host. You control that repo, and claude-nomad
never copies your configuration anywhere else.

If nomad hits a bug, it writes a crash report to `~/.cache/claude-nomad/crash/` on this machine. On
macOS, Linux and WSL2 only you can read the file; on native Windows it has the permissions of its
folder. Nothing is ever uploaded. You can attach it to a bug report if you want.

Before saving, nomad replaces your home directory and hostname, and removes credentials it
recognizes (GitHub, GitLab, Slack and AWS keys, and logins in URLs). gitleaks then removes other
secrets it finds, working on a temporary copy that is deleted afterward. If gitleaks is missing,
fails or times out, the last line of the report says so.

## Outbound network requests

When your sync repo is on `github.com` and the GitHub CLI (`gh`) is installed, `nomad push`,
`nomad sync`, `nomad doctor` and `nomad init` ask GitHub through `gh` whether the repo is private.
The question names your repo and uses your own `gh` login. `nomad doctor` and `nomad init` also use
`gh` to look at the repo's GitHub Actions setting, and `nomad init` uses it to create the repo and
turn Actions off.

Apart from that, `nomad doctor` contacts at most three endpoints, all read-only. Each request is a plain `GET` that
fetches public data. It tries curl first and falls back to wget, and each attempt is capped at
three seconds. None sends any information about you or your configuration:

- **npm registry** (`registry.npmjs.org`): on every run, reads the latest published claude-nomad
  version so the doctor can warn you when a newer release is available. The version comparison
  happens locally.
- **JSON Schema Store** (`json.schemastore.org`): only when you pass `--check-schema`, fetches the
  public Claude Code settings schema used to validate your local `settings.json`. The default
  `nomad doctor`, and the plugin's session-start hook, never makes this request.
- **Claude Code docs** (`code.claude.com`): only when you pass `--check-schema`, fetches the public
  settings reference page, which lists settings the schema has not caught up to yet. Like the schema
  request, the default `nomad doctor` and the session-start hook never make it.

The doctor also prints your configured Git remote, but that is a local read of `.git/config` (via
`git remote get-url origin`), not a network request. Sync to that remote happens through `git` only
when you explicitly run `nomad pull`, `nomad push` or `nomad sync` (which does both), or ask the
remote whether it is empty with `nomad init --remote <url>`, against infrastructure you own and
control.

`nomad update` runs `npm update -g claude-nomad`, which downloads the new release from the npm
registry. It does this only when you run it.

Like any request, these show your IP address to the service you contact (your Git host, GitHub, npm,
the schema store or the Claude Code docs). The claude-nomad project and its author do not receive
it. You can also use the tool offline; these checks then report as unavailable.

## The Claude Code plugin

The companion plugin adds slash commands and a session-start hook that shell out to the local
`nomad` CLI. The hook runs the default `nomad doctor`, so its only outbound network requests are the
npm version check and the GitHub questions described above. A second hook compares local files after each reply and makes no
network requests. The plugin introduces no data collection or network activity of
its own.

## Changes

This policy may be revised as the tool changes. The authoritative version is the one published with
the current release on this site.
