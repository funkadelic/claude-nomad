---
title: claude-nomad
description: Sync your Claude Code config across machines.
template: splash
hero:
  title: '<span class="prompt-glyph">&gt;_</span> nomad'
  tagline: Sync your Claude Code config across machines.
  actions:
    - text: Quickstart
      link: /claude-nomad/quickstart/
      icon: right-arrow
    - text: Commands reference
      link: /claude-nomad/commands/
      variant: minimal
---

**Your entire Claude Code setup on every machine, conversation history included.**

Open Claude Code on a second machine and none of your skills, slash commands, settings or past
conversations are there. **claude-nomad** keeps them in sync through a private Git repo you control.
Run `nomad sync` on any machine: it pulls your latest config, then publishes your local changes.

- **Resume your sessions on any machine.** Start a conversation on your desktop and continue it on
  your laptop, even if the project is in a different folder there.
- **Every push is scanned for secrets.** Your credential files never sync. Only paths on an
  allow-list are pushed, and [gitleaks](https://github.com/gitleaks/gitleaks) scans them first. If
  it finds something, the push stops.
- **One setup, with per-machine settings.** Your skills, slash commands, rules and settings are the
  same everywhere. Model choice, MCP URLs and env vars can differ per machine.
