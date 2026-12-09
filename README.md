# memarium

Cross-device sync for your AI coding sessions.

`memarium` is the npm CLI half of a two-package system. It collects
Claude Code, Claude Desktop, GitHub Copilot (VS Code Chat and CLI), Codex,
and Antigravity sessions on every machine you use, pushes them to a private git repo,
and lets you `resume` a session
on a different laptop than where it started.

For digest + recall (typed memory — episodes, decisions, "what did
past-me figure out" queries), install the **Claude Code plugin**:

```text
/plugin marketplace add june9593/memarium-plugin
/plugin install memarium
```

The plugin is independent — install it without the npm CLI if you only
work on one machine. Install both if you want sync + digest.

## Install

Requires Node.js 20+ and, for Git sync, Git 2.25+ (NUL-delimited staging pathspecs).
Antigravity and Codex history recovery read SQLite databases and need Node.js
22.13+ (built-in `node:sqlite`); on older Node, sync skips them with a notice.

```sh
npm install -g memarium
memarium init
```

The wizard walks you through:

1. **Sync to a remote git repo?** (yes/no — local-only is also valid)
2. **Repo URL** + local checkout path
3. **Stable device name** for this machine's git branch (defaults to a
   cleaned hostname; pick a physical label like `desk-mac` if it drifts)

CI cross-device aggregation is auto-enabled when you sync to a remote, and
assistant reasoning is always included in synced markdown.

After init, push your sessions:

```sh
memarium sync
```

## Supported session sources

- Claude Code (`~/.claude/projects/`)
- VS Code Copilot Chat (`workspaceStorage`)
- Codex Desktop and interactive Codex CLI (`~/.codex/sessions/` and
  `~/.codex/archived_sessions/`). Threads whose rollout file Codex has pruned
  are recovered from Codex's local SQLite history; a session already synced
  from its rollout file is never replaced by the SQLite copy.
- Claude Desktop Cowork sessions (`local-agent-mode-sessions/` in the Claude
  app data directory)
- GitHub Copilot CLI and VS Code agent-host sessions (`~/.copilot/session-state/`).
  Background runs without a project directory are skipped.
- Antigravity client and CLI (`~/.gemini/antigravity/`,
  `~/.gemini/antigravity-cli/`). Subagent conversations are excluded; if the
  conversation database is missing or unreadable, that source is skipped.

`codex exec` batch runs and Codex's internal subagent/guardian child threads
are intentionally excluded from the default sync corpus, as are subagent
prompts in Copilot CLI sessions.

Sessions without a project folder are filed under `claude-desktop` or
`outside-of-project`; the memarium plugin (0.31.0+) treats both as
pseudo-projects and does not digest them.

Rendered titles and filenames prefer the provider's own session name when
available (`Copilot customTitle`, `Codex thread_name`), then fall back to the
first real user message. Copilot titles include both stored initial titles and
later renames; clearing a title restores the fallback. On case-insensitive
filesystems, a case-only rename updates the displayed title but keeps the file's
on-disk spelling, so the index path also works in the case-sensitive Git tree.

After upgrading, the next sync reimports local Copilot `chatSessions` once,
including unchanged JSON/JSONL files. It updates the same session-ID index entry
and removes a superseded rendered filename only after saving the new index.
No manual rename script or index reset is needed; source sessions are untouched.
If you use both packages, update the CLI and plugin so they agree on titles.
Sessions whose source is no longer on this device keep their existing names;
resync them on the device holding the source. `memarium prune` can preview any
older unindexed orphan files separately.

## Cross-device resume

Once you've synced from machine A, machine B can continue any indexed source
session in a fresh Claude Code conversation:

```sh
# On machine B (after `memarium sync` refreshes the aggregated spool):
memarium list-sessions --since 7d
memarium resume <sessionId-or-shortId>
```

`resume` reads the rendered session Markdown and supplies it as context to a
new `claude` process. It does not copy source JSONL, mutate Claude internals,
or natively resume a Codex/Copilot thread.

If A and B have different home directory layouts (for example
`/home/alice` vs `/home/bob`), configure the path translation once:

```sh
memarium config --map-path /home/alice=/home/bob
```

## Commands

| Command | What it does |
|---|---|
| `memarium init` | Interactive wizard. One-time setup. |
| `memarium sync` | Extract local sessions, push to your device branch. |
| `memarium list-sessions [--project --since --device]` | List sessions in spool, sortable for resume. |
| `memarium resume <sessionId>` | Start fresh Claude Code with the rendered source session as context. |
| `memarium config [--map-path FROM=TO]` | Read or modify `~/.memarium/config.json`. |
| `memarium upgrade` | `npm install -g memarium@latest`. |
| `memarium doctor` | Health check: CLI, config, spool state, plugin install status. |
| `memarium prune [--apply]` | Preview unindexed rendered Markdown; delete only with `--apply`. Does not rescan sources. |
| `memarium workflow <init\|...>` | Install GitHub Actions for cross-device aggregation. |
| `memarium list` | List sessions in spool (simple table). |
| `memarium show <ref>` | Print one session's markdown to stdout. |
| `memarium cat <path>` | Print one file from the spool to stdout. |

## Files written

- `~/.memarium/config.json` — your settings (`mode 0600`)
- `~/.memarium/session-repo/` — git working tree of your private memory repo
  - `raw_sessions/<tool>/<project>/<date>/*.md` — one rendered Markdown file per source session
  - `.memarium/index.json` — spool index (co-owned with the plugin)
  - `memory/` and `.memarium/index.memory.json` (+ `index.entity.json` / `index.qa.json`) — written by the plugin if you have it installed

The plugin generates typed-memory records; the npm CLI transports those files
and indexes along with sessions rather than performing the digest itself.
The standalone plugin can also initialize the spool Git repo and commit/push
its allowlisted files through `finalize`. CLI setup/configuration manages
`config.json`; pending memory proposals and usage counters remain device-local.

## Migration from v0.4.x

If you upgraded from v0.4.x and miss `memarium prepare` / `recall` —
digest + recall now run in-session via the Claude Code plugin's
`/memarium` and `/memarium-recall` skills (the old `publish` / `serve` /
`build-site` book commands were retired in the book→memory collapse).
Install the plugin as shown at the top of this README. Your existing
`~/.memarium/session-repo/` data is unchanged; the plugin reads it and
writes its own additions there.

### Note for v0.4.x upgraders: spool format is single-`.md`-per-session

Starting in 0.6.0, sync writes a **single `.md` per session** under
`raw_sessions/<tool>/<project>/<date>/` — no `.raw.json` or `.jsonl`
sibling. The `.md` carries everything via YAML frontmatter (commits,
files_touched, tools_used, candidate_decisions) plus a `# Table of
Contents` block with `→L<line>` jump offsets and the body. `memarium
resume` reads this `.md` directly; for sessions larger than ~200 KB it
embeds only the manifest + TOC inline and points Claude at the on-disk
file (chunked mode, 0.7.0+).

If a pre-0.6 spool still contains `.raw.json` or `.jsonl` siblings, keep a
backup and verify the indexed Markdown before removing any redundant legacy
files. Upgrade and run normal sync on the device that still has the source
sessions. **Do not delete the whole `raw_sessions/` tree or reset the index to
force a migration:** the shared store can contain other projects and the only
remaining copy of sessions whose sources are gone. Older siblings are not used
by current resume; remove only individually verified redundant files after backup.

If your repo also accumulated duplicate `.md` files or `1970-01-01/`
empty-shell dirs from the 0.5–0.7.0 Copilot extractor bugs, run
`memarium prune` (added 0.7.1) to clean orphans first.

See [CHANGELOG](./CHANGELOG.md) for the full breaking-change list.

## Repo layout (for contributors)

- `src/` — TypeScript source
  - `commands/` — one file per CLI subcommand
  - `commands/resume/` — list-sessions, resume, path-rewrite, config-pathmap
  - `digest/` — manifest/TOC rendering helpers plus project/session filtering; shared contracts are mirrored into the plugin
  - `sources/` — Claude Code, Copilot, and Codex adapters
- `tests/` — vitest, parallel structure to src/
- `assets/{workflows,scripts}` — GitHub Actions YAML + cross-device aggregate script
- `bin/memarium.ts` — commander entry, built to `dist/bin/memarium.js`

## License

MIT
