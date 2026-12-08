import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, existsSync, cpSync, readFileSync, writeFileSync, chmodSync, statSync, rmSync, appendFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSync, ensureDeviceBranchOnConfig, readConfigWithMigration } from "../../src/commands/sync.js";
import { loadIndex } from "../../src/index-store.js";
import * as configModule from "../../src/config.js";
import * as gitOpsModule from "../../src/git-ops.js";
import type { Config } from "../../src/config.js";

function baseCfg(overrides: Partial<Config> = {}): Config {
  return {
    repoPath: "/tmp/x",
    repoUrl: "git@example.com:x.git",
    deviceBranch: "",
    runner: "claude-cli",
    
    enableAggregateCI: false,
    includeReasoning: true,
    threadingConcurrency: 4,
    threadingMaxAttempts: 3,
    digestEnabled: true,
    ...overrides,
  };
}

describe("ensureDeviceBranchOnConfig", () => {
  it("migrates when deviceBranch is empty string", () => {
    const r = ensureDeviceBranchOnConfig(baseCfg({ deviceBranch: "" }));
    expect(r.migrated).toBe(true);
    expect(r.cfg.deviceBranch.length).toBeGreaterThan(0);
  });
  it("no-op when deviceBranch is set", () => {
    const r = ensureDeviceBranchOnConfig(baseCfg({ deviceBranch: "my-device" }));
    expect(r.migrated).toBe(false);
    expect(r.cfg.deviceBranch).toBe("my-device");
  });
});

describe("readConfigWithMigration", () => {
  it("writes back the migrated config when deviceBranch was empty", () => {
    const cfg = baseCfg({ deviceBranch: "" });
    const writes: Config[] = [];
    const readSpy = vi.spyOn(configModule, "readConfig").mockReturnValue(cfg);
    const writeSpy = vi.spyOn(configModule, "writeConfig").mockImplementation((c) => { writes.push(c); });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const result = readConfigWithMigration();
      expect(result.deviceBranch.length).toBeGreaterThan(0);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.deviceBranch).toBe(result.deviceBranch);
    } finally {
      readSpy.mockRestore();
      writeSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

const fixturesDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "fixtures");
const emptyCodexRoot = join(fixturesDir, "does-not-exist-codex");

describe("runSync — extract + raw push only (v0.2: no LLM)", () => {
  let repo: string;
  let claudeRoot: string;
  let vscodeRoot: string;
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "memvc-repo-"));
    claudeRoot = mkdtempSync(join(tmpdir(), "memarium-test-claude-fixture-"));
    const proj = join(claudeRoot, "-home-me-code-demo");
    mkdirSync(proj, { recursive: true });
    cpSync(join(fixturesDir, "claude", "claude-session.jsonl"), join(proj, "abc12345.jsonl"));
    vscodeRoot = mkdtempSync(join(tmpdir(), "memvc-vscode-"));
  });

  it("extracts new sessions, writes files, updates index", async () => {
    const result = await runSync({
      repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
    });
    expect(result.newCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    const idx = loadIndex(repo);
    expect(Object.keys(idx.entries).length).toBe(1);
    const entry = Object.values(idx.entries)[0]!;
    expect(existsSync(join(repo, entry.relativePath))).toBe(true);
    // Markdown sibling exists
    const mdPath = entry.relativePath.replace(".raw.json", ".md");
    expect(existsSync(join(repo, mdPath))).toBe(true);
  });

  it("skips unchanged sessions on second run", async () => {
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });
    const result2 = await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });
    expect(result2.newCount).toBe(0);
    expect(result2.skippedCount).toBe(1);
  });

  it("never creates digest artifacts (book/ or memory/) — that's /memarium's job, not sync's", async () => {
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });
    expect(existsSync(join(repo, "book"))).toBe(false);
    expect(existsSync(join(repo, "memory"))).toBe(false);
  });

  it("skips empty-shell sessions (0 messages) without writing files or indexing", async () => {
    // Plant a Copilot empty-shell chatSessions file alongside the existing
    // fixtures. VS Code creates these for every chat tab opened — even
    // ones the user immediately closes.
    const emptyWs = join(vscodeRoot, "hashEmpty");
    mkdirSync(join(emptyWs, "chatSessions"), { recursive: true });
    cpSync(
      join(fixturesDir, "copilot", "workspace.json"),
      join(emptyWs, "workspace.json"),
    );
    // kind=0 init + kind=1 patch, no requests = empty shell. Mirrors the
    // shape we found across 142 such files on the maintainer's machine.
    const shell = [
      JSON.stringify({ kind: 0, v: { version: 3, sessionId: "empty-shell-cccc", requests: [] } }),
      JSON.stringify({ kind: 1, k: ["responderUsername"], v: "GitHub Copilot" }),
    ].join("\n") + "\n";
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(emptyWs, "chatSessions", "empty-shell-cccc.jsonl"), shell);

    const result = await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });
    // 1 real claude session written, 1 empty shell skipped
    expect(result.newCount).toBe(1);
    expect(result.skippedCount).toBeGreaterThanOrEqual(1);

    // No 1970-01-01 directory created for the empty shell
    expect(existsSync(join(repo, "raw_sessions/copilot"))).toBe(false);
  });
});

describe("runSync — Copilot custom-title migration", () => {
  let sandbox: string;
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "memarium-copilot-title-"));
    vi.stubEnv("HOME", sandbox);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("migrates and pushes a legacy filename once, then follows title-only renames and clearing", async () => {
    const repo = join(sandbox, "repo");
    const claudeRoot = join(sandbox, "empty-claude");
    const vscodeRoot = join(sandbox, "vscode");
    const codexRoot = join(fixturesDir, "does-not-exist-codex");
    const ws = join(vscodeRoot, "hashTitle");
    mkdirSync(join(ws, "chatSessions"), { recursive: true });
    cpSync(join(fixturesDir, "copilot", "workspace.json"), join(ws, "workspace.json"));
    const sourcePath = join(ws, "chatSessions", "sess-bbbb2222.jsonl");
    cpSync(join(fixturesDir, "copilot", "vscode-copilot-chatsessions.jsonl"), sourcePath);

    const oldRelativePath = "raw_sessions/copilot/code-demo/2025-06-15/First-user-turn__sess-bbb.md";
    mkdirSync(join(repo, "raw_sessions/copilot/code-demo/2025-06-15"), { recursive: true });
    writeFileSync(join(repo, oldRelativePath), "legacy first-prompt render\n");
    mkdirSync(join(repo, ".memarium"), { recursive: true });
    const st = statSync(sourcePath);
    const legacySha = createHash("sha256").update(readFileSync(sourcePath)).digest("hex");
    writeFileSync(join(repo, ".memarium/index.json"), JSON.stringify({
      version: 1,
      entries: {
        "copilot:sess-bbbb2222": {
          sessionId: "sess-bbbb2222",
          shortId: "sess-bbb",
          tool: "copilot",
          project: "code-demo",
          projectRaw: "/home/me/code/demo",
          startedAt: "2025-06-15T15:06:40.000Z",
          endedAt: "2025-06-15T15:08:40.000Z",
          nameSlug: "First-user-turn",
          displayName: "First user turn",
          relativePath: oldRelativePath,
          sourcePath,
          sourceMtimeMs: st.mtimeMs,
          sourceSha256: legacySha,
        },
      },
    }));

    const { simpleGit } = await import("simple-git");
    const remote = join(sandbox, "origin.git");
    mkdirSync(remote);
    await simpleGit(remote).raw(["init", "--bare", "-b", "main"]);
    const git = simpleGit(repo);
    await git.raw(["init", "-b", "device-test"]);
    await git.addConfig("user.name", "Test");
    await git.addConfig("user.email", "test@example.com");
    await git.add(".");
    await git.commit("seed legacy first-prompt filename");
    await git.addRemote("origin", remote);
    await git.push("origin", "device-test");
    const options = {
      repoPath: repo, claudeRoot, vscodeRoot, codexRoot,
      push: true, repoUrl: remote, deviceBranch: "device-test",
    };
    const result = await runSync(options);
    const idx = loadIndex(repo);
    const entry = idx.entries["copilot:sess-bbbb2222"]!;
    expect(result.newCount).toBe(1);
    expect(Object.keys(idx.entries)).toEqual(["copilot:sess-bbbb2222"]);
    expect(entry.displayName).toBe("Final Copilot session title");
    expect(entry.relativePath).not.toBe(oldRelativePath);
    expect(existsSync(join(repo, oldRelativePath))).toBe(false);
    expect(existsSync(join(repo, entry.relativePath))).toBe(true);
    expect(result.pushed).toBe(true);
    const migratedMd = readFileSync(join(repo, entry.relativePath), "utf8");
    expect(migratedMd).toContain("displayName: Final Copilot session title");
    expect(migratedMd).toContain("First user turn");
    expect(statSync(sourcePath).mtimeMs).toBe(st.mtimeMs);
    expect(createHash("sha256").update(readFileSync(sourcePath)).digest("hex")).toBe(legacySha);

    async function expectRemotePath(expectedPath: string) {
      const remoteGit = simpleGit(remote);
      const remoteIndex = JSON.parse(await remoteGit.show(["device-test:.memarium/index.json"]));
      expect(Object.keys(remoteIndex.entries)).toEqual(["copilot:sess-bbbb2222"]);
      expect(remoteIndex.entries["copilot:sess-bbbb2222"].relativePath).toBe(expectedPath);
      const paths = (await remoteGit.raw(["ls-tree", "-r", "--name-only", "device-test", "--", "raw_sessions"]))
        .trim().split("\n");
      expect(paths).toEqual([expectedPath]);
    }

    await expectRemotePath(entry.relativePath);
    const second = await runSync(options);
    expect(second).toMatchObject({ newCount: 0, skippedCount: 1, committed: false });

    // Keep mtime fixed: appending only the title must still invalidate the SHA.
    appendFileSync(sourcePath, JSON.stringify({ kind: 1, k: ["customTitle"], v: "Renamed provider title" }) + "\n");
    utimesSync(sourcePath, st.atime, st.mtime);
    expect((await runSync(options)).newCount).toBe(1);
    const renamed = loadIndex(repo).entries["copilot:sess-bbbb2222"]!;
    expect(renamed.displayName).toBe("Renamed provider title");
    expect(renamed.sessionId).toBe(entry.sessionId);
    expect(renamed.shortId).toBe(entry.shortId);
    expect(existsSync(join(repo, entry.relativePath))).toBe(false);
    await expectRemotePath(renamed.relativePath);

    appendFileSync(sourcePath, JSON.stringify({ kind: 1, k: ["customTitle"], v: "" }) + "\n");
    expect((await runSync(options)).newCount).toBe(1);
    const cleared = loadIndex(repo).entries["copilot:sess-bbbb2222"]!;
    expect(cleared.displayName).toBe("First user turn");
    expect(existsSync(join(repo, renamed.relativePath))).toBe(false);
    await expectRemotePath(cleared.relativePath);
    expect((await runSync(options)).newCount).toBe(0);
  }, 30_000);
});

describe("runSync — Codex JSONL", () => {
  let repo: string;
  let claudeRoot: string;
  let vscodeRoot: string;
  let codexRoot: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "memarium-codex-repo-"));
    claudeRoot = mkdtempSync(join(tmpdir(), "memarium-codex-claude-"));
    vscodeRoot = mkdtempSync(join(tmpdir(), "memarium-codex-vscode-"));
    codexRoot = mkdtempSync(join(tmpdir(), "memarium-codex-root-"));
    cpSync(join(fixturesDir, "codex"), codexRoot, { recursive: true });
  });

  it("writes Desktop, interactive CLI, fork, and archived sessions under codex index keys", async () => {
    const first = await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
    expect(first.newCount).toBe(4);
    const idx = loadIndex(repo);
    expect(Object.keys(idx.entries)).toHaveLength(4);
    expect(Object.keys(idx.entries).every((key) => key.startsWith("codex:"))).toBe(true);
    expect(Object.values(idx.entries).every((entry) =>
      entry.relativePath.startsWith("raw_sessions/codex/") &&
      existsSync(join(repo, entry.relativePath)),
    )).toBe(true);

    const second = await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
    expect(second.newCount).toBe(0);
    expect(second.skippedCount).toBe(4);
  });

  it("stores same-title Codex sessions with colliding tail shortIds at distinct paths", async () => {
    const ids = [
      "019f0000-aaaa-7000-8000-1111deadbeef",
      "019f0000-bbbb-7000-8000-2222deadbeef",
    ];
    const sessionDir = join(codexRoot, "sessions/2026/09/02");
    mkdirSync(sessionDir, { recursive: true });
    for (const id of ids) {
      writeFileSync(join(sessionDir, `rollout-${id}.jsonl`), [
        JSON.stringify({ timestamp: "2026-09-02T00:00:00Z", type: "session_meta", payload: {
          id, timestamp: "2026-09-02T00:00:00Z", cwd: "/home/test/code/collision",
          originator: "codex-tui", source: "cli",
        } }),
        JSON.stringify({ timestamp: "2026-09-02T00:00:01Z", type: "event_msg", payload: {
          type: "user_message", message: "same visible title",
        } }),
      ].join("\n") + "\n");
    }

    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
    const idx = loadIndex(repo);
    const paths = ids.map((id) => idx.entries[`codex:${id}`]!.relativePath);
    expect(new Set(paths).size).toBe(2);
    expect(paths[0]).toContain(ids[0]!);
    expect(paths[1]).toContain(ids[1]!);
    expect(paths.every((path) => existsSync(join(repo, path)))).toBe(true);
  });

  it("does not extract or replace the index when branch synchronization fails", async () => {
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
    const id = "019f0000-1111-7000-8000-0000aaaabbbb";
    const indexPath = join(repo, ".memarium/index.json");
    const oldEntry = loadIndex(repo).entries[`codex:${id}`]!;
    const titleIndex = join(codexRoot, "session_index.jsonl");
    writeFileSync(titleIndex, readFileSync(titleIndex, "utf8") + JSON.stringify({
      id, thread_name: "Rename before failed preflight", updated_at: "2026-09-02T12:00:00Z",
    }) + "\n");

    const { simpleGit } = await import("simple-git");
    const git = simpleGit(repo);
    await git.raw(["init", "-b", "device-test"]);
    await git.addConfig("user.email", "test@example.com");
    await git.addConfig("user.name", "Test");
    await git.add(".");
    await git.commit("seed");
    await git.addRemote("origin", join(tmpdir(), "missing-memarium-remote.git"));
    const fastForward = vi.spyOn(gitOpsModule, "fastForwardBranch")
      .mockRejectedValue(new Error("forced preflight failure"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const result = await runSync({
        repoPath: repo,
        claudeRoot,
        vscodeRoot,
        codexRoot,
        push: true,
        repoUrl: join(tmpdir(), "missing-memarium-remote.git"),
        deviceBranch: "device-test",
      });
      expect(result).toMatchObject({ newCount: 0, committed: false, pushed: false });
      const persisted = loadIndex(repo).entries[`codex:${id}`]!;
      expect(persisted.relativePath).toBe(oldEntry.relativePath);
      expect(existsSync(join(repo, oldEntry.relativePath))).toBe(true);
    } finally {
      fastForward.mockRestore();
      log.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("does not delete the indexed render when saving the replacement index fails", async () => {
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
    const id = "019f0000-1111-7000-8000-0000aaaabbbb";
    const indexPath = join(repo, ".memarium/index.json");
    const oldPath = loadIndex(repo).entries[`codex:${id}`]!.relativePath;
    const titleIndex = join(codexRoot, "session_index.jsonl");
    writeFileSync(titleIndex, readFileSync(titleIndex, "utf8") + JSON.stringify({
      id, thread_name: "Rename before failed save", updated_at: "2026-09-02T12:00:00Z",
    }) + "\n");
    chmodSync(indexPath, 0o444);
    try {
      await expect(runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot })).rejects.toThrow();
      expect(existsSync(join(repo, oldPath))).toBe(true);
    } finally {
      chmodSync(indexPath, 0o644);
    }
  });

  it("reimports a title-only rename and removes the superseded rendered file", async () => {
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
    const id = "019f0000-1111-7000-8000-0000aaaabbbb";
    const before = loadIndex(repo).entries[`codex:${id}`]!;
    const oldPath = before.relativePath;
    const titleIndex = join(codexRoot, "session_index.jsonl");
    writeFileSync(titleIndex, readFileSync(titleIndex, "utf8") + JSON.stringify({
      id,
      thread_name: "Renamed retry policy",
      updated_at: "2026-09-01T11:00:00Z",
    }) + "\n");

    const result = await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
    const after = loadIndex(repo).entries[`codex:${id}`]!;
    expect(result.newCount).toBe(1);
    expect(result.skippedCount).toBe(3);
    expect(after.relativePath).not.toBe(oldPath);
    expect(existsSync(join(repo, after.relativePath))).toBe(true);
    expect(existsSync(join(repo, oldPath))).toBe(false);
  });
});

describe("runSync — workflow file inheritance from main (P1, 0.8.1)", () => {
  let bareRemote: string;
  let workRepo: string;
  let tmpHome: string;
  let claudeRoot: string;
  let vscodeRoot: string;

  beforeEach(async () => {
    const { writeFileSync } = await import("node:fs");
    const { simpleGit } = await import("simple-git");

    tmpHome = mkdtempSync(join(tmpdir(), "vb-wfsync-home-"));
    vi.stubEnv("HOME", tmpHome);

    bareRemote = mkdtempSync(join(tmpdir(), "vb-wfsync-bare-"));
    await simpleGit().cwd(bareRemote).raw(["init", "--bare", "-b", "main"]);

    // Plant `.github/workflows/memarium-aggregate.yml` on the bare's main.
    const seed = mkdtempSync(join(tmpdir(), "vb-wfsync-seed-"));
    const sg = simpleGit(seed);
    await sg.raw(["init", "-b", "main"]);
    await sg.addConfig("user.email", "t@t");
    await sg.addConfig("user.name", "t");
    mkdirSync(join(seed, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(seed, ".github/workflows/memarium-aggregate.yml"),
      "name: memarium aggregate memory\non: { push: { branches-ignore: [main] } }\njobs: { aggregate: { runs-on: ubuntu-latest, steps: [{ run: 'echo hi' }] } }\n",
    );
    await sg.add(".");
    await sg.commit("seed main with aggregate workflow");
    await sg.addRemote("origin", bareRemote);
    await sg.push("origin", "main");

    // Now set up the user's workRepo cloning from bare and switching to a
    // fresh device branch (no .github/ in the working tree yet).
    workRepo = mkdtempSync(join(tmpdir(), "vb-wfsync-clone-"));
    await simpleGit().clone(bareRemote, workRepo);
    const wg = simpleGit(workRepo);
    await wg.addConfig("user.email", "u@u");
    await wg.addConfig("user.name", "u");
    // Branch off main and DELETE .github/ to simulate the "fresh device
    // after wipe+reinit" state where the device branch starts empty.
    await wg.checkoutLocalBranch("mini-fresh");
    await wg.raw(["rm", "-rf", ".github"]);
    await wg.commit("wipe", ["--allow-empty"]);

    claudeRoot = mkdtempSync(join(tmpdir(), "vb-wfsync-claude-"));
    const proj = join(claudeRoot, "-home-me-code-demo");
    mkdirSync(proj, { recursive: true });
    cpSync(join(fixturesDir, "claude", "claude-session.jsonl"), join(proj, "abc12345.jsonl"));
    vscodeRoot = mkdtempSync(join(tmpdir(), "vb-wfsync-vscode-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("first push of a fresh device branch picks up .github/workflows/memarium-aggregate.yml from main, commits and pushes it", async () => {
    await runSync({
      repoPath: workRepo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
      push: true,
      repoUrl: bareRemote,
      deviceBranch: "mini-fresh",
    });

    const { simpleGit } = await import("simple-git");
    // The file should now exist on the LOCAL device branch's working tree.
    expect(existsSync(join(workRepo, ".github/workflows/memarium-aggregate.yml"))).toBe(true);

    // …and the bare remote's mini-fresh branch should also have it (= CI will now trigger on future pushes).
    const tip = await simpleGit(bareRemote).raw(["ls-tree", "-r", "mini-fresh"]);
    expect(tip).toContain(".github/workflows/memarium-aggregate.yml");
  }, 30_000);

  it("no-op when device branch already has an identical workflow file", async () => {
    const { writeFileSync, readFileSync } = await import("node:fs");
    const { simpleGit } = await import("simple-git");
    // Plant the same workflow content locally first
    mkdirSync(join(workRepo, ".github/workflows"), { recursive: true });
    const wfContent = "name: memarium aggregate memory\non: { push: { branches-ignore: [main] } }\njobs: { aggregate: { runs-on: ubuntu-latest, steps: [{ run: 'echo hi' }] } }\n";
    writeFileSync(join(workRepo, ".github/workflows/memarium-aggregate.yml"), wfContent);
    await simpleGit(workRepo).add(".github/workflows/memarium-aggregate.yml");
    await simpleGit(workRepo).commit("pre-seed workflow on device branch");

    await runSync({
      repoPath: workRepo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
      push: true,
      repoUrl: bareRemote,
      deviceBranch: "mini-fresh",
    });

    // File still present (untouched)
    expect(readFileSync(join(workRepo, ".github/workflows/memarium-aggregate.yml"), "utf8")).toBe(wfContent);
  }, 30_000);

  it("silently skips when main has no workflow file (fresh-remote, pre-`workflow init` case)", async () => {
    // Reset bare to one with no .github/
    const { writeFileSync } = await import("node:fs");
    const { simpleGit } = await import("simple-git");
    const freshBare = mkdtempSync(join(tmpdir(), "vb-wfsync-bare2-"));
    await simpleGit().cwd(freshBare).raw(["init", "--bare", "-b", "main"]);
    const seed = mkdtempSync(join(tmpdir(), "vb-wfsync-seed2-"));
    const sg = simpleGit(seed);
    await sg.raw(["init", "-b", "main"]);
    await sg.addConfig("user.email", "t@t");
    await sg.addConfig("user.name", "t");
    writeFileSync(join(seed, "README.md"), "no workflow yet\n");
    await sg.add(".");
    await sg.commit("seed no-workflow main");
    await sg.addRemote("origin", freshBare);
    await sg.push("origin", "main");

    const freshClone = mkdtempSync(join(tmpdir(), "vb-wfsync-clone2-"));
    await simpleGit().clone(freshBare, freshClone);
    const wg = simpleGit(freshClone);
    await wg.addConfig("user.email", "u@u");
    await wg.addConfig("user.name", "u");
    await wg.checkoutLocalBranch("mini-fresh2");

    await runSync({
      repoPath: freshClone, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
      push: true,
      repoUrl: freshBare,
      deviceBranch: "mini-fresh2",
    });

    // Workflow file should NOT have been created — main has none to copy.
    expect(existsSync(join(freshClone, ".github/workflows/memarium-aggregate.yml"))).toBe(false);
  }, 30_000);
});

describe("runSync — memory/ staging (0.8.6)", () => {
  let bareRemote: string;
  let workRepo: string;
  let tmpHome: string;
  let claudeRoot: string;
  let vscodeRoot: string;

  beforeEach(async () => {
    const { writeFileSync } = await import("node:fs");
    const { simpleGit } = await import("simple-git");

    tmpHome = mkdtempSync(join(tmpdir(), "vb-memsync-home-"));
    vi.stubEnv("HOME", tmpHome);

    bareRemote = mkdtempSync(join(tmpdir(), "vb-memsync-bare-"));
    await simpleGit().cwd(bareRemote).raw(["init", "--bare", "-b", "main"]);

    // Seed main with a minimal commit so the remote exists and has a main ref.
    const seed = mkdtempSync(join(tmpdir(), "vb-memsync-seed-"));
    const sg = simpleGit(seed);
    await sg.raw(["init", "-b", "main"]);
    await sg.addConfig("user.email", "t@t");
    await sg.addConfig("user.name", "t");
    writeFileSync(join(seed, "README.md"), "seed\n");
    await sg.add(".");
    await sg.commit("seed main");
    await sg.addRemote("origin", bareRemote);
    await sg.push("origin", "main");

    // Clone and switch to a device branch.
    workRepo = mkdtempSync(join(tmpdir(), "vb-memsync-clone-"));
    await simpleGit().clone(bareRemote, workRepo);
    const wg = simpleGit(workRepo);
    await wg.addConfig("user.email", "u@u");
    await wg.addConfig("user.name", "u");
    await wg.checkoutLocalBranch("memsync-device");

    claudeRoot = mkdtempSync(join(tmpdir(), "vb-memsync-claude-"));
    const proj = join(claudeRoot, "-home-me-code-demo");
    mkdirSync(proj, { recursive: true });
    cpSync(join(fixturesDir, "claude", "claude-session.jsonl"), join(proj, "abc12345.jsonl"));
    vscodeRoot = mkdtempSync(join(tmpdir(), "vb-memsync-vscode-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stages and commits memory/ + .memarium/index.memory.json when memory-write has produced them", async () => {
    const { writeFileSync } = await import("node:fs");
    const { simpleGit } = await import("simple-git");

    // Simulate what memory-write produces: a typed-memory file + the memory index.
    mkdirSync(join(workRepo, "memory", "semantic", "code-src"), { recursive: true });
    writeFileSync(
      join(workRepo, "memory", "semantic", "code-src", "fact.md"),
      "---\ntype: semantic\nscope: code-src\nslug: fact\n---\n# fact\nsome remembered fact\n",
    );
    mkdirSync(join(workRepo, ".memarium"), { recursive: true });
    writeFileSync(
      join(workRepo, ".memarium", "index.memory.json"),
      JSON.stringify({ version: 1, entries: [{ type: "semantic", scope: "code-src", slug: "fact", path: "memory/semantic/code-src/fact.md" }] }),
    );

    await runSync({
      repoPath: workRepo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
      push: true,
      repoUrl: bareRemote,
      deviceBranch: "memsync-device",
    });

    // Both files should now be tracked on the bare remote's device branch.
    const tip = await simpleGit(bareRemote).raw(["ls-tree", "-r", "memsync-device"]);
    expect(tip).toContain("memory/semantic/code-src/fact.md");
    expect(tip).toContain(".memarium/index.memory.json");
  }, 30_000);

  it("no-ops cleanly when no memory/ directory exists (no empty commit)", async () => {
    const { simpleGit } = await import("simple-git");

    // No memory/ written — sync should still succeed without error.
    const result = await runSync({
      repoPath: workRepo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
      push: true,
      repoUrl: bareRemote,
      deviceBranch: "memsync-device",
    });

    expect(result.newCount).toBeGreaterThanOrEqual(1);

    // memory/ should not appear in the committed tree.
    const tip = await simpleGit(bareRemote).raw(["ls-tree", "-r", "memsync-device"]);
    expect(tip).not.toContain("memory/");
  }, 30_000);

  it("stages and commits .memarium/index.entity.json when entity-write has produced it", async () => {
    const { writeFileSync } = await import("node:fs");
    const { simpleGit } = await import("simple-git");

    // Simulate what entity-write produces: entity .md files under memory/entities/
    // plus the entity index at .memarium/index.entity.json.
    mkdirSync(join(workRepo, "memory", "entities", "_global"), { recursive: true });
    writeFileSync(
      join(workRepo, "memory", "entities", "_global", "Tab.md"),
      "---\nid: _global/Tab\ntitle: Tab\n---\n# Tab\nA browser tab.\n",
    );
    mkdirSync(join(workRepo, ".memarium"), { recursive: true });
    writeFileSync(
      join(workRepo, ".memarium", "index.entity.json"),
      JSON.stringify({ version: 1, entries: { "_global/Tab": { id: "_global/Tab", title: "Tab", path: "memory/entities/_global/Tab.md", updatedAt: "2026-06-01T00:00:00.000Z" } } }),
    );

    await runSync({
      repoPath: workRepo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
      push: true,
      repoUrl: bareRemote,
      deviceBranch: "memsync-device",
    });

    // Both the entity .md and the entity index should be on the device branch.
    const tip = await simpleGit(bareRemote).raw(["ls-tree", "-r", "memsync-device"]);
    expect(tip).toContain("memory/entities/_global/Tab.md");
    expect(tip).toContain(".memarium/index.entity.json");
  }, 30_000);

  it("stages and commits .memarium/index.qa.json when qa-write has produced it", async () => {
    const { writeFileSync } = await import("node:fs");
    const { simpleGit } = await import("simple-git");

    mkdirSync(join(workRepo, "memory", "qa", "_global"), { recursive: true });
    writeFileSync(
      join(workRepo, "memory", "qa", "_global", "how-to-build-aaaa1111.md"),
      "---\nid: qa/_global/how-to-build-aaaa1111\nquestion: How do I build?\nanswerSummary: npm build\n---\n# How do I build?\nRun npm run build.\n",
    );
    mkdirSync(join(workRepo, ".memarium"), { recursive: true });
    writeFileSync(
      join(workRepo, ".memarium", "index.qa.json"),
      JSON.stringify({ version: 1, entries: { "qa/_global/how-to-build-aaaa1111": { id: "qa/_global/how-to-build-aaaa1111", question: "How do I build?", answerSummary: "npm build", path: "memory/qa/_global/how-to-build-aaaa1111.md", updatedAt: "2026-06-11T00:00:00.000Z" } } }),
    );

    await runSync({
      repoPath: workRepo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot,
      push: true,
      repoUrl: bareRemote,
      deviceBranch: "memsync-device",
    });

    const tip = await simpleGit(bareRemote).raw(["ls-tree", "-r", "memsync-device"]);
    expect(tip).toContain("memory/qa/_global/how-to-build-aaaa1111.md");
    expect(tip).toContain(".memarium/index.qa.json");
  }, 30_000);
});

describe("runSync — orphan index prune (0.8.4)", () => {
  let repo: string;
  let claudeRoot: string;
  let vscodeRoot: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "vb-orphan-repo-"));
    claudeRoot = mkdtempSync(join(tmpdir(), "vb-orphan-claude-"));
    vscodeRoot = mkdtempSync(join(tmpdir(), "vb-orphan-vscode-"));
  });

  it("removes index entries whose source jsonl is gone AND whose rendered md is gone", async () => {
    // First sync: plant a session, get an index entry written.
    const proj = join(claudeRoot, "-home-me-code-demo");
    mkdirSync(proj, { recursive: true });
    cpSync(join(fixturesDir, "claude", "claude-session.jsonl"), join(proj, "abc12345.jsonl"));
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });

    // Sanity: 1 indexed entry, 1 rendered md
    let idx = loadIndex(repo);
    expect(Object.keys(idx.entries).length).toBe(1);
    const onlyEntry = Object.values(idx.entries)[0]!;
    expect(existsSync(join(repo, onlyEntry.relativePath))).toBe(true);

    // Simulate the orphan condition: delete BOTH the source jsonl (= user
    // wiped ~/.claude/projects/) AND the rendered md (= manual cleanup or
    // historic 0.6-era artifact whose source has long been gone).
    const { rmSync, unlinkSync } = await import("node:fs");
    unlinkSync(join(proj, "abc12345.jsonl"));
    rmSync(join(repo, onlyEntry.relativePath));

    // Second sync: the prune pass should clean the orphan entry.
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });

    idx = loadIndex(repo);
    expect(Object.keys(idx.entries).length).toBe(0);
  });

  it("keeps entries whose md still exists even if source jsonl is gone", async () => {
    // Common during cross-device aggregation: the source jsonl was on
    // another machine; this clone only has the rendered md. Don't prune
    // those — they're still useful for `resume` consumption.
    const proj = join(claudeRoot, "-home-me-code-demo");
    mkdirSync(proj, { recursive: true });
    cpSync(join(fixturesDir, "claude", "claude-session.jsonl"), join(proj, "abc12345.jsonl"));
    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });

    // Delete the source jsonl but KEEP the rendered md
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(proj, "abc12345.jsonl"));

    await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot: emptyCodexRoot });

    const idx = loadIndex(repo);
    expect(Object.keys(idx.entries).length).toBe(1);
  });
});

const hasNodeSqlite = (() => {
  try {
    const mod = createRequire(import.meta.url)("node:sqlite");
    return typeof mod?.DatabaseSync === "function";
  } catch {
    return false;
  }
})();

describe("runSync — Antigravity + Copilot CLI + Claude Desktop multi-source", () => {
  it.skipIf(!hasNodeSqlite)("writes sessions from antigravity, copilot CLI, and claude desktop under their tool namespaces", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "memarium-multisource-"));
    try {
      const { execFileSync } = await import("node:child_process");
      const repo = join(sandbox, "repo");
      const claudeRoot = join(sandbox, "claude-cli");
      const claudeDesktop = join(sandbox, "claude-desktop");
      const vscodeRoot = join(sandbox, "vscode");
      const copilotCli = join(sandbox, "copilot-cli");
      const codexRoot = join(sandbox, "codex");
      const agRoot = join(sandbox, "antigravity");

      // 1. Claude Desktop Cowork audit.jsonl
      const desktopSessDir = join(claudeDesktop, "local-agent-mode-sessions", "org", "prof", "abcd1234");
      mkdirSync(desktopSessDir, { recursive: true });
      writeFileSync(
        join(desktopSessDir, "audit.jsonl"),
        [
          JSON.stringify({
            type: "user",
            session_id: "abcd1234-1111-4000-8000-000000000001",
            timestamp: "2026-12-07T01:00:00Z",
            message: { role: "user", content: "Summarize the cowork session requirements." },
          }),
          JSON.stringify({
            type: "assistant",
            session_id: "abcd1234-1111-4000-8000-000000000001",
            timestamp: "2026-12-07T01:00:05Z",
            message: { role: "assistant", content: [{ type: "text", text: "Here is the summary of cowork requirements." }] },
          }),
        ].join("\n") + "\n",
      );

      // 2. Copilot CLI session-state
      const cpDir = join(copilotCli, "cp111111-2222-4000-8000-000000000002");
      mkdirSync(cpDir, { recursive: true });
      writeFileSync(
        join(cpDir, "workspace.yaml"),
        "id: cp111111-2222-4000-8000-000000000002\ncwd: /home/me/code/cp-demo\nclient_name: github/cli\nname: Copilot CLI Sync Test\n",
      );
      writeFileSync(
        join(cpDir, "events.jsonl"),
        JSON.stringify({
          type: "user.message",
          timestamp: "2026-12-07T02:00:00Z",
          data: { content: "Check copilot cli sync support in memarium." },
        }) + "\n",
      );

      // 3. Antigravity transcript + conversation_summaries.db
      const agId = "ag222222-3333-4000-8000-000000000003";
      const agLogs = join(agRoot, "brain", agId, ".system_generated", "logs");
      mkdirSync(agLogs, { recursive: true });
      execFileSync("sqlite3", [
        join(agRoot, "conversation_summaries.db"),
        `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', workspace_uris TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '', nesting_depth INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT '');
         INSERT INTO conversation_summaries VALUES ('${agId}', '', '', 'outside-of-project', '', 0, '');`,
      ]);
      writeFileSync(
        join(agLogs, "transcript_full.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            created_at: "2026-12-07T03:00:00Z",
            content: "<USER_REQUEST>\nTest Antigravity sync pipeline\n</USER_REQUEST>",
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            created_at: "2026-12-07T03:00:05Z",
            content: "Antigravity sync pipeline works.",
            tool_calls: [{ name: "edit_file", args: { Path: "/home/me/code/ag-demo/src/index.ts" } }],
          }),
        ].join("\n") + "\n",
      );

      const first = await runSync({
        repoPath: repo,
        claudeRoot,
        claudeDesktopRoots: [claudeDesktop],
        vscodeRoot,
        copilotCliRoot: copilotCli,
        codexRoot,
        antigravityRoots: [agRoot],
      });
      expect(first.newCount).toBe(3);

      const idx = loadIndex(repo);
      expect(Object.keys(idx.entries).sort()).toEqual([
        "antigravity:ag222222-3333-4000-8000-000000000003",
        "claude:abcd1234-1111-4000-8000-000000000001",
        "copilot:cp111111-2222-4000-8000-000000000002",
      ]);

      const agMd = readFileSync(
        join(repo, idx.entries["antigravity:ag222222-3333-4000-8000-000000000003"]!.relativePath),
        "utf8",
      );
      expect(agMd).toContain("tool: antigravity");
      expect(agMd).toContain("/home/me/code/ag-demo/src/index.ts");

      // Fallback pseudo-project labels must not pass isRealProjectPath into digest
      const { isRealProjectPath } = await import("../../src/digest/project-filter.js");
      expect(isRealProjectPath("claude-desktop")).toBe(false);
      expect(isRealProjectPath("outside-of-project")).toBe(false);

      // Idempotent second run
      const second = await runSync({
        repoPath: repo,
        claudeRoot,
        claudeDesktopRoots: [claudeDesktop],
        vscodeRoot,
        copilotCliRoot: copilotCli,
        codexRoot,
        antigravityRoots: [agRoot],
      });
      expect(second.newCount).toBe(0);
      expect(second.skippedCount).toBe(3);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasNodeSqlite)("never overwrites a previously synced Codex rollout render when the rollout is pruned and SQLite still holds the thread", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "memarium-codex-protect-"));
    try {
      const { execFileSync } = await import("node:child_process");
      const repo = join(sandbox, "repo");
      const claudeRoot = join(sandbox, "claude");
      const vscodeRoot = join(sandbox, "vscode");
      const codexRoot = join(sandbox, "codex");
      const sessDir = join(codexRoot, "sessions", "2026", "09", "01");
      mkdirSync(sessDir, { recursive: true });

      const threadId = "019f0000-aaaa-7000-8000-111122223333";
      const rolloutPath = join(sessDir, `rollout-${threadId}.jsonl`);
      writeFileSync(
        rolloutPath,
        [
          JSON.stringify({
            timestamp: "2026-09-01T10:00:00Z",
            type: "session_meta",
            payload: { id: threadId, cwd: "/home/me/code/demo", originator: "codex-tui", source: "cli" },
          }),
          JSON.stringify({
            timestamp: "2026-09-01T10:00:01Z",
            type: "event_msg",
            payload: { type: "user_message", message: "High fidelity rollout prompt" },
          }),
          JSON.stringify({
            timestamp: "2026-09-01T10:00:02Z",
            type: "event_msg",
            payload: { type: "agent_message", message: "High fidelity rollout reply with complete details." },
          }),
        ].join("\n") + "\n",
      );

      // Seed SQLite with a lossy copy of the same thread
      const esc = (s: string) => `'${s.replace(/'/g, "''")}'`;
      execFileSync("sqlite3", [
        join(codexRoot, "state_5.sqlite"),
        `CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT, title TEXT, originator TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, attached_thread_parent_id TEXT);
         INSERT INTO threads VALUES (${esc(threadId)}, ${esc(rolloutPath)}, 1788256800, 1788256810, 'cli', '/home/me/code/demo', 'Lossy SQLite copy', NULL, 1788256800000, 1788256810000, NULL);`,
      ]);
      execFileSync("sqlite3", [
        join(codexRoot, "thread_history_1.sqlite"),
        `CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, item_type TEXT);
         INSERT INTO thread_items VALUES (${esc(threadId)}, 't1', 'u1', 1, 1788256801000, ${esc(JSON.stringify({ type: "userMessage", id: "u1", content: [{ type: "text", text: "Lossy sqlite prompt" }] }))}, 'userMessage');`,
      ]);

      // First sync: captures high-fidelity rollout
      const first = await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
      expect(first.newCount).toBe(1);
      const beforeEntry = loadIndex(repo).entries[`codex:${threadId}`]!;
      expect(beforeEntry.sourcePath).toBe(rolloutPath);
      const beforeMd = readFileSync(join(repo, beforeEntry.relativePath), "utf8");
      expect(beforeMd).toContain("High fidelity rollout reply with complete details.");

      // Codex prunes rollout file from disk
      rmSync(rolloutPath);

      // Second sync: SQLite fallback MUST NOT overwrite the existing rollout render
      const second = await runSync({ repoPath: repo, claudeRoot, vscodeRoot, codexRoot });
      expect(second.newCount).toBe(0);
      const afterEntry = loadIndex(repo).entries[`codex:${threadId}`]!;
      expect(afterEntry.sourcePath).toBe(rolloutPath);
      expect(readFileSync(join(repo, afterEntry.relativePath), "utf8")).toBe(beforeMd);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
