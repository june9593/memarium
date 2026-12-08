import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AntigravityAdapter,
  extractAntigravityUserText,
  parseFirstWorkspaceUri,
} from "../../src/sources/antigravity.js";

const hasNodeSqlite = (() => {
  try {
    const mod = createRequire(import.meta.url)("node:sqlite");
    return typeof mod?.DatabaseSync === "function";
  } catch {
    return false;
  }
})();

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function createSummariesDb(
  dbPath: string,
  rows: {
    id: string;
    title?: string;
    workspaceUris?: string;
    projectId?: string;
    parentId?: string;
    nestingDepth?: number;
    source?: string;
  }[],
  parentEdges: { conversationId: string; parentId: string }[] = [],
): void {
  const stmts = [
    `CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT ''
    );`,
    `CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    );`,
  ];
  const esc = (s: string) => `'${s.replace(/'/g, "''")}'`;
  for (const r of rows) {
    stmts.push(
      `INSERT INTO conversation_summaries VALUES (${esc(r.id)}, ${esc(r.title ?? "")}, ${esc(r.workspaceUris ?? "")}, ${esc(r.projectId ?? "")}, ${esc(r.parentId ?? "")}, ${r.nestingDepth ?? 0}, ${esc(r.source ?? "")});`,
    );
  }
  for (const e of parentEdges) {
    stmts.push(
      `INSERT INTO conversation_parents VALUES (${esc(e.conversationId)}, ${esc(e.parentId)});`,
    );
  }
  execFileSync("sqlite3", [dbPath, stmts.join("\n")]);
}

function writeTranscript(root: string, id: string, lines: unknown[], fileName = "transcript_full.jsonl"): string {
  const logsDir = join(root, "brain", id, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  const p = join(logsDir, fileName);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

describe("AntigravityAdapter", () => {
  it("extracts <USER_REQUEST> body and strips metadata tags", () => {
    const raw = [
      "<USER_REQUEST>",
      "Add Antigravity session sync support",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-08T17:53:05+08:00.",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>Model Selection changed</USER_SETTINGS_CHANGE>",
    ].join("\n");
    expect(extractAntigravityUserText(raw)).toBe("Add Antigravity session sync support");
  });

  it("parses file:// workspace URIs from JSON array including Windows paths", () => {
    const ws = "/home/dev/projects/my project";
    const json = JSON.stringify([pathToFileURL(ws).href]);
    expect(parseFirstWorkspaceUri(json)).toBe(ws);
    expect(parseFirstWorkspaceUri(JSON.stringify(["file:///C:/work/dev/repo"]))).toBe("C:\\work\\dev\\repo");
    expect(parseFirstWorkspaceUri("")).toBe("");
  });

  it.skipIf(!hasNodeSqlite)("discovers client + CLI roots, excludes subagents, and parses thinking + tools", async () => {
    const clientRoot = makeDir("ag-client-");
    const cliRoot = makeDir("ag-cli-");
    const projPath = "/home/me/code/demo";

    createSummariesDb(
      join(clientRoot, "conversation_summaries.db"),
      [
        {
          id: "11111111-aaaa-4000-8000-000000000001",
          title: "Antigravity Client Sync Design",
          workspaceUris: JSON.stringify([pathToFileURL(projPath).href]),
          projectId: "proj-1",
          parentId: "",
          nestingDepth: 0,
        },
        {
          id: "22222222-bbbb-4000-8000-000000000002",
          title: "Subagent research",
          workspaceUris: JSON.stringify([pathToFileURL(projPath).href]),
          parentId: "11111111-aaaa-4000-8000-000000000001",
          nestingDepth: 1,
        },
      ],
      [
        {
          conversationId: "33333333-cccc-4000-8000-000000000003",
          parentId: "11111111-aaaa-4000-8000-000000000001",
        },
      ],
    );

    createSummariesDb(join(cliRoot, "conversation_summaries.db"), [
      {
        id: "44444444-dddd-4000-8000-000000000004",
        title: "Antigravity CLI Session",
        workspaceUris: JSON.stringify([pathToFileURL("/home/me/code/cli-app").href]),
        source: "CORTEX_TRAJECTORY_SOURCE_CLI",
      },
    ]);

    writeTranscript(clientRoot, "11111111-aaaa-4000-8000-000000000001", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-08T09:53:05Z",
        content: "<USER_REQUEST>\nImplement Antigravity adapter\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-08T09:53:10Z",
        thinking: "First inspect src/types.ts.",
        content: "Let me check the types file.",
        tool_calls: [
          { name: "update_focus", args: { focus: "Reading types" } },
          { name: "read_file", args: { Path: "/home/me/code/demo/src/types.ts" } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-12-08T09:53:11Z",
        content: "Created At: 2026-12-08T17:53:11+08:00\nCompleted At: 2026-12-08T17:53:11+08:00\nOK",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-12-08T09:53:12Z",
        content: "Created At: 2026-12-08T17:53:12+08:00\nCompleted At: 2026-12-08T17:53:12+08:00\nexport type Tool = 'claude';",
      },
    ]);

    // Subagent by summary row — must be excluded
    writeTranscript(clientRoot, "22222222-bbbb-4000-8000-000000000002", [
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T09:54:00Z", content: "subagent prompt" },
    ]);

    // Subagent only in conversation_parents table — must be excluded
    writeTranscript(clientRoot, "33333333-cccc-4000-8000-000000000003", [
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T09:55:00Z", content: "parent-table subagent" },
    ]);

    // CLI session
    writeTranscript(cliRoot, "44444444-dddd-4000-8000-000000000004", [
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T10:00:00Z", content: "<USER_REQUEST>\nVerify CLI sync\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-08T10:00:05Z", content: "CLI sync verified." },
    ]);

    const adapter = new AntigravityAdapter([clientRoot, cliRoot]);
    const found = [];
    for await (const d of adapter.discover()) found.push(d);
    expect(found).toHaveLength(2);

    const sessions = await Promise.all(found.map((d) => d.load()));
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));

    const clientSession = byId.get("11111111-aaaa-4000-8000-000000000001")!;
    expect(clientSession.tool).toBe("antigravity");
    expect(clientSession.shortId).toBe("11111111");
    expect(clientSession.displayName).toBe("Antigravity Client Sync Design");
    expect(clientSession.projectRaw).toBe(projPath);
    expect(clientSession.project).toBe("code-demo");
    expect(clientSession.messages).toHaveLength(3); // user, assistant (with thinking + read_file), tool_result (update_focus omitted)
    expect(clientSession.messages[0]!.text).toBe("Implement Antigravity adapter");
    expect(clientSession.messages[1]!.reasoning).toBe("First inspect src/types.ts.");
    const toolUses = clientSession.messages[1]!.contentBlocks!.filter((b) => b.type === "tool_use");
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]).toMatchObject({ name: "read_file", input: { Path: "/home/me/code/demo/src/types.ts" } });
    const toolRes = clientSession.messages[2]!.contentBlocks![0]!;
    expect(toolRes).toMatchObject({
      type: "tool_result",
      content: "export type Tool = 'claude';",
      toolUseId: "ag-1-1",
    });

    const cliSession = byId.get("44444444-dddd-4000-8000-000000000004")!;
    expect(cliSession.displayName).toBe("Antigravity CLI Session");
    expect(cliSession.project).toBe("code-cli-app");
  });

  it.skipIf(!hasNodeSqlite)("deduplicates same conversationId across roots by preferring the newer transcript", async () => {
    const r1 = makeDir("ag-dup1-");
    const r2 = makeDir("ag-dup2-");
    const id = "55555555-eeee-4000-8000-000000000005";

    createSummariesDb(join(r1, "conversation_summaries.db"), [{ id }]);
    createSummariesDb(join(r2, "conversation_summaries.db"), [{ id }]);

    const p1 = writeTranscript(r1, id, [
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T08:00:00Z", content: "older copy" },
    ]);
    const p2 = writeTranscript(r2, id, [
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T09:00:00Z", content: "newer copy" },
    ]);
    utimesSync(p1, new Date("2026-12-08T08:00:00Z"), new Date("2026-12-08T08:00:00Z"));
    utimesSync(p2, new Date("2026-12-08T09:00:00Z"), new Date("2026-12-08T09:00:00Z"));

    const found = [];
    for await (const d of new AntigravityAdapter([r1, r2]).discover()) found.push(d);
    expect(found).toHaveLength(1);
    const s = await found[0]!.load();
    expect(s.messages[0]!.text).toBe("newer copy");
  });

  it("fails closed (yields nothing) when conversation_summaries.db is missing or unreadable", async () => {
    const corruptRoot = makeDir("ag-corrupt-db-");
    writeFileSync(join(corruptRoot, "conversation_summaries.db"), "not a valid sqlite database");
    writeTranscript(corruptRoot, "66666666-ffff-4000-8000-000000000006", [
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T10:00:00Z", content: "could be a subagent" },
    ]);

    const missingDbRoot = makeDir("ag-missing-db-");
    writeTranscript(missingDbRoot, "77777777-ffff-4000-8000-000000000007", [
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-08T10:00:00Z", content: "also could be a subagent" },
    ]);

    const found = [];
    for await (const d of new AntigravityAdapter([corruptRoot, missingDbRoot]).discover()) found.push(d);
    expect(found).toHaveLength(0);
  });
});
