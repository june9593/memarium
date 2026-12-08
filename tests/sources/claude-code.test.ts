import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeAdapter, sanitizeMessageText } from "../../src/sources/claude-code.js";
import { fileURLToPath } from "node:url";

const fixturesDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "fixtures", "claude");

describe("ClaudeCodeAdapter", () => {
  it("parses a JSONL fixture into NormalizedSession", async () => {
    const adapter = new ClaudeCodeAdapter(fixturesDir);
    const found = [];
    for await (const d of adapter.discover()) found.push(d);
    expect(found.length).toBe(1);
    const s = await found[0].load();
    expect(s.tool).toBe("claude");
    expect(s.sessionId).toBe("abc12345-cbf6-41f0-ab88-5cb425caba57");
    expect(s.shortId).toBe("abc12345");
    expect(s.project).toBe("code-demo");
    expect(s.nameSlug).toBe("Fix-the-auth-bug-in-login-flow");
    expect(s.displayName).toBe("Fix the auth bug in login flow");
    expect(s.messages.length).toBe(2);  // "thanks" (< 10 chars) sanitized away
    expect(s.messages[0].role).toBe("user");
    expect(s.messages[1].role).toBe("assistant");
    expect(s.startedAt).toBe("2026-04-13T03:36:53.475Z");
    expect(s.endedAt).toBe("2026-04-13T03:40:00.000Z");
  });
});

describe("ClaudeCodeAdapter — pollution filter", () => {
  let claudeRoot: string;
  beforeEach(() => {
    claudeRoot = mkdtempSync(join(tmpdir(), "memarium-claude-test-"));
  });

  it("skips top-level project dirs that look like memarium scratch", async () => {
    // Real-looking project dir
    const realProj = join(claudeRoot, "-home-me-code-demo");
    mkdirSync(realProj, { recursive: true });
    writeFileSync(join(realProj, "session-1.jsonl"), '{"sessionId":"s1","cwd":"/home/me/code/demo"}\n');

    // Polluted dirs — different shapes
    const polluted1 = join(claudeRoot, "-private-var-folders-zm-x-T-memarium-claude-Abc");
    mkdirSync(polluted1, { recursive: true });
    writeFileSync(join(polluted1, "junk.jsonl"), '{"sessionId":"junk","cwd":"/private/var/folders/x/T/memarium-claude-Abc"}\n');

    const polluted2 = join(claudeRoot, "-var-folders-y-T-memarium-claude-Def");
    mkdirSync(polluted2, { recursive: true });
    writeFileSync(join(polluted2, "junk2.jsonl"), '{"sessionId":"junk2","cwd":"/var/folders/y/T/memarium-claude-Def"}\n');

    const polluted3 = join(claudeRoot, "-tmp-memarium-claude-Ghi");
    mkdirSync(polluted3, { recursive: true });
    writeFileSync(join(polluted3, "junk3.jsonl"), '{"sessionId":"junk3","cwd":"/tmp/memarium-claude-Ghi"}\n');

    // Generic memarium-claude name without the standard tmpdir prefix
    const polluted4 = join(claudeRoot, "-some-random-path-memarium-claude-Jkl");
    mkdirSync(polluted4, { recursive: true });
    writeFileSync(join(polluted4, "junk4.jsonl"), '{"sessionId":"junk4","cwd":"/x/memarium-claude-Jkl"}\n');

    // Legit developer work in /tmp/experiment — must NOT be filtered out.
    const realTmpProj = join(claudeRoot, "-tmp-experiment");
    mkdirSync(realTmpProj, { recursive: true });
    writeFileSync(join(realTmpProj, "real-tmp.jsonl"), '{"sessionId":"real-tmp","cwd":"/tmp/experiment"}\n');

    const adapter = new ClaudeCodeAdapter(claudeRoot);
    const sourcePaths: string[] = [];
    for await (const ds of adapter.discover()) {
      sourcePaths.push(ds.sourcePath);
    }
    // Real session yielded.
    expect(sourcePaths.some((p) => p.includes("-home-me-code-demo"))).toBe(true);
    // Legit tmp-rooted developer work also yielded — we only filter memarium's own scratch.
    expect(sourcePaths.some((p) => p.includes("-tmp-experiment"))).toBe(true);
    // No memarium-claude scratch yielded — assertion is on discover() itself,
    // not on load(), so a filter regression cannot be masked by parse errors.
    // (The mkdtemp root itself contains "memarium-claude-test-" so we check the
    // junk filenames that only exist inside the polluted dirs.)
    expect(sourcePaths.some((p) => p.endsWith("junk.jsonl"))).toBe(false);
    expect(sourcePaths.some((p) => p.endsWith("junk2.jsonl"))).toBe(false);
    expect(sourcePaths.some((p) => p.endsWith("junk3.jsonl"))).toBe(false);
    expect(sourcePaths.some((p) => p.endsWith("junk4.jsonl"))).toBe(false);
  });

  it("skips subagents/ subdirs at any depth", async () => {
    const proj = join(claudeRoot, "-home-me-real-project");
    mkdirSync(proj, { recursive: true });
    // A real top-level session.
    writeFileSync(join(proj, "real.jsonl"), '{"sessionId":"real","cwd":"/home/me/real-project"}\n');
    // A subagents/ subdir nested inside an outer session's dir.
    const outerSession = join(proj, "outer-session-id");
    mkdirSync(join(outerSession, "subagents"), { recursive: true });
    writeFileSync(
      join(outerSession, "subagents", "agent-foo.jsonl"),
      '{"sessionId":"agent-foo","cwd":"/home/me/real-project"}\n',
    );
    // A nested subagents/ deeper still (defensive).
    mkdirSync(join(outerSession, "subagents", "nested-stuff"), { recursive: true });
    writeFileSync(
      join(outerSession, "subagents", "nested-stuff", "agent-bar.jsonl"),
      '{"sessionId":"agent-bar","cwd":"/home/me/real-project"}\n',
    );

    const adapter = new ClaudeCodeAdapter(claudeRoot);
    const sourcePaths: string[] = [];
    for await (const ds of adapter.discover()) {
      sourcePaths.push(ds.sourcePath);
    }
    expect(sourcePaths.some((p) => p.endsWith("real.jsonl"))).toBe(true);
    expect(sourcePaths.some((p) => p.includes("/subagents/"))).toBe(false);
    expect(sourcePaths.some((p) => p.endsWith("agent-foo.jsonl"))).toBe(false);
    expect(sourcePaths.some((p) => p.endsWith("agent-bar.jsonl"))).toBe(false);
  });
});

describe("sanitizeMessageText", () => {
  it("strips <system-reminder> blocks (with body, multi-line)", () => {
    const out = sanitizeMessageText("real content\n<system-reminder>\nThe task tools haven't been used recently.\n</system-reminder>\nmore content");
    expect(out).not.toContain("system-reminder");
    expect(out).not.toContain("task tools");
    expect(out).toContain("real content");
    expect(out).toContain("more content");
  });

  it("strips <local-command-caveat> blocks", () => {
    const out = sanitizeMessageText("<local-command-caveat>Caveat: messages below were generated...</local-command-caveat>\nactual user question here");
    expect(out).not.toContain("Caveat");
    expect(out).toContain("actual user question");
  });

  it("strips <local-command-stdout> blocks (which contain ANSI noise)", () => {
    const out = sanitizeMessageText("<local-command-stdout>[38;2;153;153;153m⛁ ⛁ ⛁ Context Usage</local-command-stdout>\nuser thoughts");
    expect(out).not.toContain("⛁");
    expect(out).not.toContain("Context Usage");
    expect(out).toContain("user thoughts");
  });

  it("strips <command-message> / <command-name> / <command-args> blocks", () => {
    const out = sanitizeMessageText("<command-message>create-profile</command-message><command-name>/create-profile</command-name><command-args>Alias: teammate</command-args>real instructions");
    expect(out).not.toContain("create-profile");
    expect(out).not.toContain("teammate");
    expect(out).toContain("real instructions");
  });

  it("strips skill preamble starting with 'Base directory for this skill:' up to ---", () => {
    const out = sanitizeMessageText(`Base directory for this skill: /home/x/.claude/skills/foo

# Some skill instructions
Lots of skill template lines that aren't user content
More template
---
The actual user question after the separator`);
    expect(out).not.toContain("Base directory");
    expect(out).not.toContain("skill template");
    expect(out).toContain("actual user question");
  });

  it("drops whole text when it's an API error", () => {
    expect(sanitizeMessageText("API Error: 400 model_not_supported foobar")).toBe("");
    expect(sanitizeMessageText("  API Error: 500 timeout")).toBe("");
  });

  it("drops text < 10 chars after sanitize", () => {
    expect(sanitizeMessageText("hi")).toBe("");
    expect(sanitizeMessageText("ok thanks")).toBe("");        // 9 chars
    expect(sanitizeMessageText("ok thanks!")).toBe("ok thanks!"); // 10 chars - keep
  });

  it("strips <task-notification> blocks (background-task event noise)", () => {
    const out = sanitizeMessageText("real user message\n<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>\nmore");
    expect(out).not.toContain("task-notification");
    expect(out).not.toContain("task-id");
    expect(out).toContain("real user message");
    expect(out).toContain("more");
  });

  it("strips [Request interrupted by user...] system-injected pseudo-messages", () => {
    expect(sanitizeMessageText("[Request interrupted by user]")).toBe("");
    expect(sanitizeMessageText("[Request interrupted by user for tool use]")).toBe("");
    const out = sanitizeMessageText("real content\n[Request interrupted by user]\nmore content here");
    expect(out).not.toContain("interrupted");
    expect(out).toContain("real content");
    expect(out).toContain("more content");
  });

  it("strips multiple pollution kinds in one message + length-gates the result", () => {
    // Common real-world shape: command preamble + caveat + tiny user reply.
    const out = sanitizeMessageText("<local-command-caveat>blah</local-command-caveat><command-message>x</command-message><command-name>/x</command-name>ok");
    expect(out).toBe("");  // only "ok" left — drop
  });

  it("preserves clean user messages untouched (modulo trim)", () => {
    const real = "我修改了 OnWidgetActivationChanged 方法,需要你看看这段代码逻辑对不对...";
    expect(sanitizeMessageText(real)).toBe(real);
  });

  it("returns empty for null/undefined/empty input", () => {
    expect(sanitizeMessageText("")).toBe("");
    // @ts-expect-error testing runtime safety
    expect(sanitizeMessageText(null)).toBe("");
    // @ts-expect-error testing runtime safety
    expect(sanitizeMessageText(undefined)).toBe("");
  });
});

describe("extractParts via ClaudeCodeAdapter — content blocks", () => {
  it("preserves text, thinking, tool_use, and tool_result blocks", async () => {
    const root = mkdtempSync(join(tmpdir(), "vbk-claude-cb-"));
    const proj = join(root, "-home-me-code");
    mkdirSync(proj, { recursive: true });
    const jsonl = [
      JSON.stringify({
        type: "user",
        sessionId: "sess-1",
        cwd: "/home/me/code",
        timestamp: "2026-05-20T10:00:00Z",
        uuid: "u1",
        message: { role: "user", content: "fix the auth bug" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-1",
        cwd: "/home/me/code",
        timestamp: "2026-05-20T10:00:05Z",
        uuid: "u2",
        parentUuid: "u1",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Let me look at the auth code first" },
            { type: "text", text: "Let me read the auth file." },
            { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "/home/me/code/auth.ts" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "sess-1",
        cwd: "/home/me/code",
        timestamp: "2026-05-20T10:00:06Z",
        uuid: "u3",
        parentUuid: "u2",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu1", content: "export function login() { return null; }" },
          ],
        },
      }),
    ].join("\n") + "\n";
    writeFileSync(join(proj, "sess-1.jsonl"), jsonl);

    const adapter = new ClaudeCodeAdapter(root);
    const discovered = [];
    for await (const d of adapter.discover()) discovered.push(d);
    expect(discovered).toHaveLength(1);
    const session = await discovered[0]!.load();
    const msgs = session.messages;
    expect(msgs).toHaveLength(3);

    // User-text message: contentBlocks contains a single text block
    expect(msgs[0]!.contentBlocks).toEqual([
      { type: "text", text: "fix the auth bug" },
    ]);

    // Assistant message: thinking + text + tool_use blocks all preserved
    const asst = msgs[1]!;
    expect(asst.contentBlocks).toEqual([
      { type: "thinking", thinking: "Let me look at the auth code first" },
      { type: "text", text: "Let me read the auth file." },
      { type: "tool_use", name: "Read", input: { file_path: "/home/me/code/auth.ts" }, id: "tu1" },
    ]);

    // User tool-result message: tool_result block preserved
    expect(msgs[2]!.contentBlocks).toEqual([
      { type: "tool_result", content: "export function login() { return null; }", toolUseId: "tu1" },
    ]);

    rmSync(root, { recursive: true, force: true });
  });

  it("drops isMeta=true entries (slash-command skill body injections)", async () => {
    const root = mkdtempSync(join(tmpdir(), "vbk-claude-meta-"));
    const proj = join(root, "-home-me-code");
    mkdirSync(proj, { recursive: true });
    const jsonl = [
      // Real user, but too short → sanitized away by 10-char gate
      JSON.stringify({
        type: "user", sessionId: "sess-meta", cwd: "/home/me/code",
        timestamp: "2026-05-22T10:00:00Z", uuid: "u1",
        message: { role: "user", content: "hi" },
      }),
      // The /memarium slash command itself — tags strip to "memarium" (8 chars, dropped)
      JSON.stringify({
        type: "user", sessionId: "sess-meta", cwd: "/home/me/code",
        timestamp: "2026-05-22T10:00:01Z", uuid: "u2", parentUuid: "u1",
        message: { role: "user", content: "<command-message>memarium</command-message><command-name>/memarium</command-name>" },
      }),
      // isMeta=true: system-injected skill body. Without the filter, its
      // post-sanitize tail ("## Step 0 — Detect the mode…") would become
      // the session's displayName.
      JSON.stringify({
        type: "user", sessionId: "sess-meta", cwd: "/home/me/code",
        timestamp: "2026-05-22T10:00:02Z", uuid: "u3", parentUuid: "u2",
        isMeta: true,
        message: { role: "user", content: [{ type: "text", text: "Base directory for this skill: /home/me/.claude/skills/memarium\n\n# /memarium — writes books\n---\n## Step 0 — Detect the mode (DO THIS FIRST)" }] },
      }),
      // Real assistant reply that follows the skill execution
      JSON.stringify({
        type: "assistant", sessionId: "sess-meta", cwd: "/home/me/code",
        timestamp: "2026-05-22T10:00:03Z", uuid: "u4", parentUuid: "u3",
        message: { role: "assistant", content: [{ type: "text", text: "Hi! What would you like to work on?" }] },
      }),
    ].join("\n") + "\n";
    writeFileSync(join(proj, "sess-meta.jsonl"), jsonl);

    const adapter = new ClaudeCodeAdapter(root);
    const discovered = [];
    for await (const d of adapter.discover()) discovered.push(d);
    const session = await discovered[0]!.load();

    // The isMeta user entry must NOT appear in messages
    const userMsgs = session.messages.filter((m) => m.role === "user");
    for (const m of userMsgs) {
      expect(m.text).not.toContain("Step 0");
      expect(m.text).not.toContain("Base directory");
    }
    // displayName falls back to "untitled" because all real user inputs
    // were either too short or filtered as meta
    expect(session.displayName).toBe("untitled");
    expect(session.nameSlug).toBe("untitled");

    rmSync(root, { recursive: true, force: true });
  });
});

describe("ClaudeCodeAdapter — Claude Desktop Cowork (local-agent-mode-sessions)", () => {
  it("discovers audit.jsonl, deduplicates desktop_app echo, and attaches metadata", async () => {
    const cliRoot = mkdtempSync(join(tmpdir(), "memarium-claude-cli-"));
    const desktopRoot = mkdtempSync(join(tmpdir(), "memarium-claude-desktop-"));
    const profileDir = join(desktopRoot, "local-agent-mode-sessions", "org1", "prof1");
    const sessDir = join(profileDir, "aaaa1111");
    mkdirSync(sessDir, { recursive: true });

    writeFileSync(
      join(profileDir, "local_aaaa1111-2222-4000-8000-000000000001.json"),
      JSON.stringify({
        sessionId: "local_aaaa1111-2222-4000-8000-000000000001",
        cliSessionId: "bbbb2222-3333-4000-8000-000000000002",
        title: "Desktop Cowork Research",
        cwd: join(sessDir, "outputs"),
        userSelectedFolders: ["/home/me/code/cowork-proj"],
        createdAt: 1795979918775,
        lastActivityAt: 1795979933208,
      }),
    );

    const auditLines = [
      JSON.stringify({
        type: "user",
        session_id: "aaaa1111-2222-4000-8000-000000000001",
        client_platform: "desktop_app",
        timestamp: "2026-11-29T19:18:38.777Z",
        message: { role: "user", content: "Inspect the authentication middleware carefully." },
      }),
      JSON.stringify({
        type: "system",
        subtype: "init",
        cwd: "/private/var/empty",
        session_id: "bbbb2222-3333-4000-8000-000000000002",
      }),
      JSON.stringify({
        type: "user",
        session_id: "bbbb2222-3333-4000-8000-000000000002",
        timestamp: "2026-11-29T19:18:42.030Z",
        message: { role: "user", content: "Inspect the authentication middleware carefully." },
      }),
      JSON.stringify({
        type: "assistant",
        session_id: "bbbb2222-3333-4000-8000-000000000002",
        timestamp: "2026-11-29T19:18:45.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Reviewing middleware chain now." },
            { type: "text", text: "The authentication middleware validates JWT signatures." },
          ],
        },
      }),
    ].join("\n") + "\n";
    writeFileSync(join(sessDir, "audit.jsonl"), auditLines);

    const adapter = new ClaudeCodeAdapter(cliRoot, [desktopRoot]);
    const found = [];
    for await (const d of adapter.discover()) found.push(d);
    expect(found).toHaveLength(1);

    const session = await found[0]!.load();
    expect(session.tool).toBe("claude");
    expect(session.sessionId).toBe("bbbb2222-3333-4000-8000-000000000002");
    expect(session.displayName).toBe("Desktop Cowork Research");
    expect(session.project).toBe("code-cowork-proj");
    // Desktop echo dropped — only 1 user message + 1 assistant message
    expect(session.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(session.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(session.messages[1]!.reasoning).toBe("Reviewing middleware chain now.");

    // If the same cliSessionId already exists under ~/.claude/projects, skip desktop duplicate
    const projDir = join(cliRoot, "-home-me-code-cowork-proj");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "bbbb2222-3333-4000-8000-000000000002.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "bbbb2222-3333-4000-8000-000000000002",
        cwd: "/home/me/code/cowork-proj",
        timestamp: "2026-11-29T19:18:42.030Z",
        message: { role: "user", content: "Inspect the authentication middleware carefully." },
      }) + "\n",
    );
    const deduped = [];
    for await (const d of new ClaudeCodeAdapter(cliRoot, [desktopRoot]).discover()) deduped.push(d);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.sourcePath).toContain(cliRoot);

    rmSync(cliRoot, { recursive: true, force: true });
    rmSync(desktopRoot, { recursive: true, force: true });
  });

  it("filters isSynthetic rows, preserves un-replayed queued desktop prompts, and reads legacy local_<uuid> dir metadata", async () => {
    const cliRoot = mkdtempSync(join(tmpdir(), "memarium-claude-cli2-"));
    const desktopRoot = mkdtempSync(join(tmpdir(), "memarium-claude-desktop2-"));
    const profileDir = join(desktopRoot, "local-agent-mode-sessions", "org1", "prof1");
    const legacyDir = join(profileDir, "local_cccc3333-4444-4000-8000-000000000003");
    mkdirSync(legacyDir, { recursive: true });

    writeFileSync(
      join(profileDir, "local_cccc3333-4444-4000-8000-000000000003.json"),
      JSON.stringify({
        sessionId: "local_cccc3333-4444-4000-8000-000000000003",
        cliSessionId: "dddd4444-5555-4000-8000-000000000004",
        title: "Legacy Layout Session",
        userSelectedFolders: ["/home/me/code/legacy-folder"],
      }),
    );

    const auditLines = [
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        session_id: "cccc3333-4444-4000-8000-000000000003",
        client_platform: "desktop_app",
        timestamp: "2026-11-29T19:18:38.000Z",
        message: { role: "user", content: "First prompt that gets replayed by CLI." },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        isReplay: true,
        session_id: "dddd4444-5555-4000-8000-000000000004",
        timestamp: "2026-11-29T19:18:39.000Z",
        message: { role: "user", content: "First prompt that gets replayed by CLI." },
      }),
      JSON.stringify({
        type: "user",
        isSynthetic: true,
        session_id: "dddd4444-5555-4000-8000-000000000004",
        timestamp: "2026-11-29T19:18:40.000Z",
        message: { role: "user", content: "Synthetic runtime injection that must be skipped." },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-2",
        session_id: "cccc3333-4444-4000-8000-000000000003",
        client_platform: "desktop_app",
        timestamp: "2026-11-29T19:18:45.000Z",
        message: { role: "user", content: "Queued follow-up prompt that was never replayed." },
      }),
    ].join("\n") + "\n";
    writeFileSync(join(legacyDir, "audit.jsonl"), auditLines);

    const found = [];
    for await (const d of new ClaudeCodeAdapter(cliRoot, [desktopRoot]).discover()) found.push(d);
    expect(found).toHaveLength(1);

    const session = await found[0]!.load();
    expect(session.sessionId).toBe("dddd4444-5555-4000-8000-000000000004");
    expect(session.displayName).toBe("Legacy Layout Session");
    expect(session.project).toBe("code-legacy-folder");
    expect(session.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([
      "First prompt that gets replayed by CLI.",
      "Queued follow-up prompt that was never replayed.",
    ]);

    rmSync(cliRoot, { recursive: true, force: true });
    rmSync(desktopRoot, { recursive: true, force: true });
  });
});
