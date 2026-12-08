import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import chalk from "chalk";
import { ClaudeCodeAdapter, defaultClaudeDesktopRoots } from "../sources/claude-code.js";
import { VSCodeCopilotAdapter, defaultCopilotCliRoot } from "../sources/vscode-copilot.js";
import { CodexAdapter, codexSqliteSourceExists } from "../sources/codex.js";
import { AntigravityAdapter, defaultAntigravityRoots } from "../sources/antigravity.js";
import type { SourceAdapter } from "../sources/base.js";
import { loadIndex, saveIndex, hasUnchanged, keyFor, upsertEntry } from "../index-store.js";
import type { IndexEntry, IndexFile } from "../types.js";
import { writeSession } from "../writer.js";
import { readConfig, writeConfig, type Config } from "../config.js";
import { deviceBranchFromHostname } from "../device.js";
import { ensureRepo, commitAndPush, ensureDeviceBranch, fastForwardBranch } from "../git-ops.js";
import { migrateLegacyMainToDevice, migrateLegacyDataDir, migratedDataDirPaths } from "../migrate.js";
import { INDEX_REL } from "../repo-data-dir.js";

/**
 * `memarium sync` — extract jsonl from local sources (Claude Code, VS Code
 * Copilot Chat, and Codex), write one rendered Markdown file per session as
 * **plaintext**, then commit + push to the device branch.
 *
 * memarium v0.2 explicitly does NOT call any LLM here. The memory-writing
 * pipeline is the in-session `/memarium` slash command driven by skills/
 * memarium/SKILL.md, calling `memarium prepare` + `memarium memory-write`.
 */
export interface SyncOptions {
  repoPath: string;
  claudeRoot?: string;
  claudeDesktopRoots?: string[];
  vscodeRoot?: string;
  copilotCliRoot?: string | null;
  codexRoot?: string;
  antigravityRoots?: string[];
  push?: boolean;
  repoUrl?: string;
  deviceBranch?: string;
  /** Render assistant reasoning into raw_sessions/*.md as `> 💭`
   *  blockquotes. Caller wires this from cfg.includeReasoning. Default true. */
  includeReasoning?: boolean;
}

export interface SyncResult {
  newCount: number;
  skippedCount: number;
  pathsWritten: string[];
  committed: boolean;
  pushed: boolean;
}

export async function runSync(opts: SyncOptions): Promise<SyncResult> {
  let pushGit: Awaited<ReturnType<typeof ensureRepo>> | null = null;
  if (opts.push && opts.repoUrl && opts.deviceBranch) {
    console.log(chalk.gray(`
Opening repo at ${opts.repoPath}...`));
    pushGit = await ensureRepo(opts.repoPath, opts.repoUrl);
    const mig = await migrateLegacyMainToDevice(opts.repoPath, opts.deviceBranch);
    if (mig.migrated) {
      console.log(chalk.cyan(`Migrated legacy 'main' branch to '${opts.deviceBranch}'. 'main' is now unborn locally.`));
    }
    try { await pushGit.fetch(); } catch { /* remote may be empty / offline */ }
    console.log(chalk.gray(`Ensuring branch '${opts.deviceBranch}' is checked out...`));
    await ensureDeviceBranch(pushGit, opts.deviceBranch);
    try {
      const ff = await fastForwardBranch(pushGit, opts.deviceBranch, (stage) => console.log(chalk.gray(`  ${stage}`)));
      if (!ff.pulled && ff.reason === "no-tracking") {
        console.log(chalk.gray(`  no remote ${opts.deviceBranch} yet — first push will create it`));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(chalk.red(`! could not sync local branch with origin: ${msg}`));
      console.log(chalk.cyan(`  Skipping extraction and push. Resolve in ${opts.repoPath} and re-run \`memarium sync\`.`));
      return {
        newCount: 0,
        skippedCount: 0,
        pathsWritten: [],
        committed: false,
        pushed: false,
      };
    }
  }
  // One-shot migration: rename the newest legacy data dir (`.vibebook/`, else
  // `.memvc/`) → `.memarium/` if present. Done before loadIndex so the read
  // picks up the file at its new location.
  const dataDirMig = await migrateLegacyDataDir(opts.repoPath);
  if (dataDirMig.migrated) {
    console.log(chalk.cyan(`Migrating: renamed legacy ${dataDirMig.from}/ → .memarium/ ${dataDirMig.viaGit ? "(via git mv; staged for next commit)" : "(non-git mode)"}`));
  }

  const idx = loadIndex(opts.repoPath);

  // Collect Codex session IDs that were previously rendered from high-fidelity
  // rollout JSONL files and still have their rendered markdown on disk. Codex
  // periodically prunes old rollout files while retaining lossy summaries in
  // thread_history SQLite — passing these IDs prevents SQLite fallback from
  // degrading already-synced rollout transcripts.
  const protectedCodexRolloutIds = new Set<string>();
  for (const entry of Object.values(idx.entries)) {
    if (
      entry.tool === "codex" &&
      entry.sourcePath.endsWith(".jsonl") &&
      existsSync(join(opts.repoPath, entry.relativePath))
    ) {
      protectedCodexRolloutIds.add(entry.sessionId);
    }
  }

  const hasCustomRoots =
    opts.claudeRoot !== undefined ||
    opts.vscodeRoot !== undefined ||
    opts.codexRoot !== undefined;

  const claudeDesktopRoots =
    opts.claudeDesktopRoots ?? (hasCustomRoots ? [] : defaultClaudeDesktopRoots());
  const copilotCliRoot =
    opts.copilotCliRoot !== undefined
      ? opts.copilotCliRoot
      : (hasCustomRoots ? null : defaultCopilotCliRoot());
  const antigravityRoots =
    opts.antigravityRoots ?? (hasCustomRoots ? [] : defaultAntigravityRoots());

  const adapters: SourceAdapter[] = [
    new ClaudeCodeAdapter(opts.claudeRoot, claudeDesktopRoots),
    new VSCodeCopilotAdapter(opts.vscodeRoot, copilotCliRoot),
    new CodexAdapter(opts.codexRoot, protectedCodexRolloutIds),
    new AntigravityAdapter(antigravityRoots),
  ];

  let newCount = 0, skippedCount = 0;
  const pathsWritten: string[] = [];
  const pendingRemovals = new Set<string>();

  for (const adapter of adapters) {
    for await (const d of adapter.discover()) {
      let s;
      try {
        s = await d.load();
      } catch (err) {
        console.log(chalk.yellow(`! skip ${d.sourcePath}: ${(err as Error).message}`));
        continue;
      }
      if (hasUnchanged(idx, s.tool, s.sessionId, d.sourceMtimeMs, d.sourceSha256, opts.repoPath)) {
        skippedCount++;
        continue;
      }
      // Skip empty-shell sessions — VS Code creates a chatSessions/<id>.jsonl
      // for every chat tab the user opens (even ones they immediately
      // close), so we'd otherwise write a `1970-01-01/untitled__<id>.md`
      // for each. Audit on 2026-05-23 found 142 such shells in the maintainer's repo.
      if (s.messages.length === 0) {
        skippedCount++;
        continue;
      }
      const indexKey = keyFor(s.tool, s.sessionId);
      const previousPath = idx.entries[indexKey]?.relativePath;
      const rel = writeSession(opts.repoPath, s, { includeReasoning: opts.includeReasoning });
      pathsWritten.push(rel.md);
      if (previousPath && previousPath !== rel.md) {
        pendingRemovals.add(previousPath);
      }

      const entry: IndexEntry = {
        sessionId: s.sessionId,
        shortId: s.shortId,
        tool: s.tool,
        project: s.project,
        projectRaw: s.projectRaw,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        nameSlug: s.nameSlug,
        displayName: s.displayName,
        relativePath: rel.md,
        sourcePath: s.sourcePath,
        sourceMtimeMs: d.sourceMtimeMs,
        sourceSha256: d.sourceSha256,
      };
      upsertEntry(idx, entry);
      newCount++;
      console.log(chalk.green(`+ ${s.tool}/${s.project}/${s.nameSlug} (${s.shortId})`));
    }
  }

  // 0.8.4: prune orphan index entries — entries whose source jsonl no
  // longer exists on disk AND whose rendered .md is also gone. Pre-0.8.4,
  // a session deleted from ~/.claude/projects/ (or its workspaceStorage
  // counterpart) left its index entry forever; CI aggregate then logged
  // "missing despite spool index; skipping" for each, eating noise but
  // also losing the chance to clean up stale aggregated state on main.
  let prunedIndex = 0;
  for (const [key, e] of Object.entries(idx.entries)) {
    if (existsSync(join(opts.repoPath, e.relativePath))) continue;
    const sourceStillExists = e.tool === "codex" && e.sourcePath.includes(".sqlite#")
      ? await codexSqliteSourceExists(e.sourcePath)
      : existsSync(e.sourcePath);
    if (!sourceStillExists) {
      delete idx.entries[key];
      prunedIndex++;
    }
  }
  if (prunedIndex > 0) {
    console.log(chalk.gray(`  pruned ${prunedIndex} index entr${prunedIndex === 1 ? "y" : "ies"} (source jsonl gone)`));
  }

  saveIndex(opts.repoPath, idx);
  removeSupersededRenderedSessions(opts.repoPath, idx, pendingRemovals);

  let committed = false, pushed = false;
  if (opts.push && opts.repoUrl && opts.deviceBranch) {
    const git = pushGit!;
    const all = [...await prepareSessionStaging(git, opts.repoPath, idx), INDEX_REL];
    if (dataDirMig.migrated && dataDirMig.viaGit) {
      for (const p of migratedDataDirPaths(opts.repoPath)) all.push(p);
    }
    // P1 (0.8.1): make sure this device branch carries a copy of
    // `.github/workflows/memarium-aggregate.yml`. GitHub Actions on `push`
    // events reads the workflow definition from THE PUSHED BRANCH (not
    // from the default branch), so without this the CI never triggers on
    // freshly-init'd devices and main never gets aggregated. The file
    // itself is identical to what `memarium workflow init` planted on
    // main; we just clone-in the latest copy on every sync so device
    // branches stay in sync with workflow updates too.
    const workflowAdded = await ensureWorkflowFileFromMain(opts.repoPath, git);
    if (workflowAdded) all.push(".github/workflows/memarium-aggregate.yml");
    // memory/ (typed-memory layer, 0.8.6): the plugin's `memory-write` writes
    // memory/<type>/... + .memarium/index.memory.json into the working tree but
    // doesn't push. Stage them here so they reach the device branch and CI's
    // merge-books can aggregate memory cross-device. commitAndPush() no-ops if
    // nothing actually changed.
    if (existsSync(join(opts.repoPath, "memory"))) all.push("memory");
    if (existsSync(join(opts.repoPath, ".memarium", "index.memory.json"))) {
      all.push(".memarium/index.memory.json");
    }
    // entity index: memory/entities/ is already covered by staging
    // "memory/" above; we just need to also push the entity index so that
    // merge-books' anyEntityIndexSeen check fires on CI.
    if (existsSync(join(opts.repoPath, ".memarium", "index.entity.json"))) {
      all.push(".memarium/index.entity.json");
    }
    // qa index: memory/qa/ is already covered by staging "memory" above; we just
    // need to also push the qa index so cross-device merge-books can union it.
    if (existsSync(join(opts.repoPath, ".memarium", "index.qa.json"))) {
      all.push(".memarium/index.qa.json");
    }
    console.log(chalk.gray(`Staging ${all.length} paths and committing...`));
    const commitMsg = newCount > 0
      ? `memarium sync: +${newCount} sessions${dataDirMig.migrated ? ` (+ rename ${dataDirMig.from}/→.memarium/)` : ""}`
      : (dataDirMig.migrated ? `memarium: rename ${dataDirMig.from}/ → .memarium/` :
         `memarium sync: +${newCount} sessions`);
    const r = await commitAndPush(
      git,
      commitMsg,
      all,
      opts.deviceBranch,
      (stage) => console.log(chalk.gray(`  ${stage}`)),
    );
    committed = r.committed; pushed = r.pushed;
    if (committed && !pushed) {
      if (r.pushResult?.secretBlocked) {
        console.log(chalk.red(
          "\n  Push blocked by GitHub secret-scanning (GH013). Your raw_sessions contain something that looks like a real secret (token, API key) — typically because past AI conversations included one verbatim.",
        ));
        console.log(chalk.cyan(
          "  Fix: remove the secret from the offending raw_sessions md (or rotate it and use GitHub's unblock URL), then re-sync. A private repo + push protection is the intended guard here.",
        ));
      } else {
        console.log(chalk.yellow("Commit done, push failed or skipped."));
      }
    }
  } else if (opts.push && !opts.repoUrl) {
    console.log(chalk.gray("Local-only mode (no remote URL configured); skipping commit/push."));
  }

  // P7 (0.8.0): refresh the read-only aggregated worktree so `list-sessions`
  // / `resume` can see every sibling device's raw_sessions. Best-effort —
  // if this fails (no remote, first push didn't create main yet, network
  // issue), we just log and move on; the user's own sync still succeeded.
  if (pushed && opts.repoUrl) {
    const { refreshAggregatedWorktree } = await import("../aggregated-store.js");
    const ok = await refreshAggregatedWorktree(opts.repoPath);
    if (ok) {
      console.log(chalk.gray("  refreshed aggregated worktree (~/.memarium/aggregated/)"));
    } else {
      // Likely "main has nothing yet" on a fresh repo — CI hasn't run an
      // aggregate yet. Stays quiet unless DEBUG; this is the expected path
      // on first sync of a brand-new remote.
      if (process.env.MEMARIUM_DEBUG) {
        console.log(chalk.gray("  (aggregated worktree refresh skipped — no main yet?)"));
      }
    }
  }

  return { newCount, skippedCount, pathsWritten, committed, pushed };
}

/** Reconstruct the staging set from durable state, not this run's write log.
 * A duplicate source can replace an untracked intermediate render, and a retry
 * can skip a render written before an earlier git failure. Neither is reflected
 * reliably in pathsWritten. Repair legacy index case aliases to Git's pending
 * path spelling before committing; do not sweep unindexed files into the commit. */
async function prepareSessionStaging(
  git: Awaited<ReturnType<typeof ensureRepo>>,
  repoPath: string,
  idx: IndexFile,
): Promise<string[]> {
  // Query pending work first: a no-op must not stat/stage the entire archive.
  // --modified includes working-tree deletions; -z preserves Unicode/newlines.
  const pending = await git.raw([
    "ls-files", "--modified", "--others", "--exclude-standard", "-z", "--", "raw_sessions",
  ]);
  if (!pending) return [];
  const rawRoot = resolve(repoPath, "raw_sessions");
  const ignoreCase = (await git.raw(["config", "--bool", "--default=false", "--get", "core.ignorecase"])).trim() === "true";
  const pathKey = (path: string) => {
    const abs = resolve(repoPath, path);
    return ignoreCase ? abs.toLowerCase() : abs;
  };
  const pendingPaths = new Set(pending.split("\0").filter(Boolean));
  const canonical = new Map<string, string | undefined>();
  for (const path of pendingPaths) {
    const key = pathKey(path);
    // Never guess between multiple spellings on a misconfigured checkout.
    canonical.set(key, canonical.has(key) ? undefined : path);
  }
  const referenced = new Set<string>();
  let repaired = false;
  for (const entry of Object.values(idx.entries)) {
    const key = pathKey(entry.relativePath);
    referenced.add(key);
    const actual = canonical.get(key);
    if (ignoreCase && actual && actual !== entry.relativePath && !pendingPaths.has(entry.relativePath)) {
      entry.relativePath = actual;
      repaired = true;
    }
  }
  // Filtering deletions alone is insufficient: the published index must use
  // Git's spelling even when the missing render's source could not be parsed.
  if (repaired) saveIndex(repoPath, idx);
  const paths = new Set<string>();
  for (const path of pendingPaths) {
    const abs = resolve(repoPath, path);
    if (!abs.startsWith(rawRoot + sep)) continue;
    // Existing files must be indexed. Missing tracked files may only be
    // deleted remotely when the final index no longer references them.
    if (existsSync(abs)) {
      if (referenced.has(pathKey(path))) paths.add(path);
    } else if (!referenced.has(pathKey(path))) {
      paths.add(path);
    }
  }
  return [...paths];
}

function removeSupersededRenderedSessions(
  repoPath: string,
  idx: IndexFile,
  previousPaths: Set<string>,
): void {
  if (previousPaths.size === 0) return;
  const rawRoot = resolve(repoPath, "raw_sessions");
  // Protect the final A in A → B → A, including case-insensitive aliases.
  // Cache canonical references once, rather than rescanning for each removal.
  const referenced = new Set<string>();
  for (const entry of Object.values(idx.entries)) {
    const abs = resolve(repoPath, entry.relativePath);
    referenced.add(abs);
    try { referenced.add(realpathSync.native(abs)); } catch { /* missing render */ }
  }
  for (const previousPath of previousPaths) {
    const previousAbs = resolve(repoPath, previousPath);
    if (!previousAbs.startsWith(rawRoot + sep) || referenced.has(previousAbs)) continue;
    try {
      if (!referenced.has(realpathSync.native(previousAbs))) rmSync(previousAbs);
    } catch { /* best-effort orphan cleanup */ }
  }
}

/**
 * Ensure `.github/workflows/memarium-aggregate.yml` exists in the device
 * branch's working tree. GitHub Actions on `push` events reads the
 * workflow file from the pushed branch — not from the default branch —
 * so a device branch without this file silently never triggers CI. The
 * "fresh init never aggregated" symptom on macmini 2026-05-25 was this
 * exact path: `memarium workflow init` (0.5.3+) only writes the file to
 * main, but the new device branch had no `.github/` directory at all.
 *
 * Strategy: best-effort fetch + restore-from-main on every sync. If main
 * doesn't have the file yet (first push on a brand-new remote), silently
 * skip — the user just needs to run `memarium workflow init` once.
 *
 * Returns true when the working tree file was created OR refreshed (the
 * caller should stage it). Returns false when nothing to do or main has
 * no workflow yet.
 */
async function ensureWorkflowFileFromMain(
  repoPath: string,
  git: import("simple-git").SimpleGit,
): Promise<boolean> {
  const wfRel = ".github/workflows/memarium-aggregate.yml";
  const wfAbs = join(repoPath, wfRel);
  let mainContent: string;
  try {
    await git.fetch("origin", "main");
    mainContent = await git.show([`origin/main:${wfRel}`]);
  } catch (err) {
    if (process.env.MEMARIUM_DEBUG) {
      console.log(chalk.gray(`  (workflow file: skip — ${(err as Error).message?.split("\n")[0]})`));
    }
    return false;
  }
  if (existsSync(wfAbs)) {
    const localContent = readFileSync(wfAbs, "utf8");
    if (localContent === mainContent) return false; // already up to date
  }
  mkdirSync(join(repoPath, ".github", "workflows"), { recursive: true });
  writeFileSync(wfAbs, mainContent);
  return true;
}

/**
 * Pure helper: returns a possibly-migrated copy of cfg with deviceBranch set
 * from hostname when the input is missing/empty. `migrated` indicates whether
 * a write-back is needed.
 */
export function ensureDeviceBranchOnConfig(cfg: Config): { migrated: boolean; cfg: Config } {
  if (cfg.deviceBranch && cfg.deviceBranch.trim() !== "") {
    return { migrated: false, cfg };
  }
  return {
    migrated: true,
    cfg: { ...cfg, deviceBranch: deviceBranchFromHostname() },
  };
}

/**
 * Loads ~/.memarium/config.json and applies any in-place migrations needed by
 * current code (currently: deviceBranch self-heal). On migration, writes the
 * fixed config back to disk.
 */
export function readConfigWithMigration(): Config {
  const rawCfg = readConfig();
  const heal = ensureDeviceBranchOnConfig(rawCfg);
  if (heal.migrated) {
    console.log(chalk.cyan(
      `Migrating: legacy config missing deviceBranch. Setting to "${heal.cfg.deviceBranch}" and saving to ~/.memarium/config.json.`,
    ));
    writeConfig(heal.cfg);
  }
  return heal.cfg;
}

export async function syncCmd(): Promise<void> {
  const cfg = readConfigWithMigration();
  const r = await runSync({
    repoPath: cfg.repoPath,
    push: true,
    repoUrl: cfg.repoUrl,
    deviceBranch: cfg.deviceBranch,
    includeReasoning: cfg.includeReasoning,
  });
  console.log(chalk.bold(`\nSynced: +${r.newCount} new, ${r.skippedCount} unchanged`));
  if (r.committed) console.log(chalk.cyan(r.pushed ? "Pushed." : "Committed (push failed)."));
  if (r.newCount > 0) {
    console.log(chalk.cyan("\nNext: in Claude Code, run `/memarium` to digest into typed memory."));
  }
}
