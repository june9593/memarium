import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, existsSync, Dirent } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import type { SourceAdapter, DiscoveredSession } from "./base.js";
import type { NormalizedSession, SessionMessage, ContentBlock } from "../types.js";
import { deriveSlug } from "../slug.js";
import { cachedProjectSlug } from "../project-identity.js";
import { sanitizeMessageText } from "./claude-code.js";

// Re-import unchanged chat files once when the filename/title policy changes.
const COPILOT_CHAT_FINGERPRINT_VERSION = "custom-title-v1";
const COPILOT_CLI_FINGERPRINT_VERSION = "copilot-cli-v2";

/** Interactive client names observed in `~/.copilot/session-state/<id>/workspace.yaml`.
 *  Sessions with `cwd === "/"` from an unrecognized client (e.g. an automated
 *  background sync job) are skipped by default unless
 *  `MEMARIUM_INCLUDE_ALL_COPILOT_CLI=1` is set. */
const INTERACTIVE_COPILOT_CLIENTS = new Set([
  "",
  "github/cli",
  "copilot-cli",
  "copilot",
  "vscode-agent-host",
  "vscode",
]);

function defaultStorageRoot(): string {
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "Code", "User", "workspaceStorage");
  if (process.platform === "win32")
    return join(homedir(), "AppData", "Roaming", "Code", "User", "workspaceStorage");
  return join(homedir(), ".config", "Code", "User", "workspaceStorage");
}

export function defaultCopilotCliRoot(): string {
  return join(homedir(), ".copilot", "session-state");
}

export class VSCodeCopilotAdapter implements SourceAdapter {
  readonly name = "copilot" as const;
  private readonly cliRoot: string | null;

  constructor(
    private readonly root: string = defaultStorageRoot(),
    cliRoot?: string | null,
  ) {
    // Only auto-scan ~/.copilot/session-state when no custom VS Code root was
    // injected (preserves test isolation when callers pass a fixture `vscodeRoot`).
    this.cliRoot = cliRoot !== undefined
      ? cliRoot
      : (arguments.length === 0 ? defaultCopilotCliRoot() : null);
  }

  async *discover(): AsyncIterable<DiscoveredSession> {
    const seenSessionIds = new Set<string>();

    if (existsSync(this.root)) {
      let workspaces: Dirent[] = [];
      try { workspaces = readdirSync(this.root, { withFileTypes: true }); } catch { workspaces = []; }
      for (const w of workspaces) {
        if (!w.isDirectory()) continue;
        const wsDir = join(this.root, w.name);
        const wsPath = readWorkspacePath(join(wsDir, "workspace.json"));

        // Within a single workspace, the SAME conversation can land in BOTH
        // `chatSessions/<id>.jsonl` (the rolling-window state log, schema fixed
        // in 0.7.0) and `GitHub.copilot-chat/transcripts/<id>.jsonl` (an
        // older event-stream format). Letting both through produces twin .md
        // files at different paths because the two formats extract different
        // first-user prompts and different startedAt timestamps — same
        // sessionId, two filenames, only one of them indexed (audit on the maintainer's
        // 2026-05-23 sync surfaced 83 orphan files repo-wide). Prefer
        // chatSessions/ as the authoritative source; transcripts/ runs only
        // as a fallback when chatSessions/ doesn't have the id.
        const chatDir = join(wsDir, "chatSessions");
        const chatSessionIds = new Set<string>();

        // Legacy format (pre-2026-04): workspaceStorage/<hash>/chatSessions/<id>.json
        // Newer append-log format (2026-03+): workspaceStorage/<hash>/chatSessions/<id>.jsonl
        if (existsSync(chatDir)) {
          let files: Dirent[] = [];
          try { files = readdirSync(chatDir, { withFileTypes: true }); } catch { files = []; }
          for (const f of files) {
            if (!f.isFile()) continue;
            const isJson = f.name.endsWith(".json");
            const isJsonl = f.name.endsWith(".jsonl");
            if (!isJson && !isJsonl) continue;
            const p = join(chatDir, f.name);
            const st = statSync(p);
            if (st.size === 0) continue;
            const sid = basename(f.name, isJsonl ? ".jsonl" : ".json");
            chatSessionIds.add(sid);
            seenSessionIds.add(sid);
            const buf = readFileSync(p);
            const sha = createHash("sha256")
              .update(buf)
              .update(`\0${COPILOT_CHAT_FINGERPRINT_VERSION}`)
              .digest("hex");
            yield {
              sourcePath: p,
              sourceMtimeMs: st.mtimeMs,
              sourceSha256: sha,
              load: async () => isJsonl
                ? parseCopilotChatSessionsJsonl(p, buf.toString("utf8"), wsPath)
                : parseCopilotJson(p, buf.toString("utf8"), wsPath),
            };
          }
        }

        // New format (2026-04+): workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/<id>.jsonl
        const transcriptsDir = join(wsDir, "GitHub.copilot-chat", "transcripts");
        if (existsSync(transcriptsDir)) {
          let tfiles: Dirent[] = [];
          try { tfiles = readdirSync(transcriptsDir, { withFileTypes: true }); } catch { tfiles = []; }
          for (const f of tfiles) {
            if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
            const id = basename(f.name, ".jsonl");
            if (chatSessionIds.has(id)) continue; // chatSessions/ wins for same workspace+sessionId
            seenSessionIds.add(id);
            const p = join(transcriptsDir, f.name);
            const st = statSync(p);
            if (st.size === 0) continue;
            const buf = readFileSync(p);
            const sha = createHash("sha256").update(buf).digest("hex");
            yield {
              sourcePath: p,
              sourceMtimeMs: st.mtimeMs,
              sourceSha256: sha,
              load: async () => parseCopilotTranscript(p, buf.toString("utf8"), wsPath),
            };
          }
        }
      }
    }

    // GitHub Copilot CLI & VS Code Agent Host sessions under ~/.copilot/session-state/<uuid>/
    if (this.cliRoot && existsSync(this.cliRoot)) {
      let dirs: Dirent[] = [];
      try {
        dirs = readdirSync(this.cliRoot, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        dirs = [];
      }
      const includeAll = process.env.MEMARIUM_INCLUDE_ALL_COPILOT_CLI === "1";
      for (const d of dirs) {
        if (!d.isDirectory() || d.name.startsWith(".")) continue;
        const sessionDir = join(this.cliRoot, d.name);
        const eventsPath = join(sessionDir, "events.jsonl");
        if (!existsSync(eventsPath)) continue;

        const meta = readCopilotWorkspaceYaml(join(sessionDir, "workspace.yaml"));
        const sessionId = meta.id || d.name;
        if (seenSessionIds.has(sessionId)) continue;
        if (!includeAll && isAutomatedCopilotCliSession(meta)) continue;

        let st, buf;
        try {
          st = statSync(eventsPath);
          buf = readFileSync(eventsPath);
        } catch {
          continue;
        }
        if (st.size === 0) continue;

        seenSessionIds.add(sessionId);
        const metaKey = JSON.stringify({
          id: sessionId,
          cwd: meta.gitRoot || meta.cwd,
          name: meta.name,
        });
        const sha = createHash("sha256")
          .update(buf)
          .update("\0")
          .update(metaKey)
          .update(`\0${COPILOT_CLI_FINGERPRINT_VERSION}`)
          .digest("hex");
        yield {
          sourcePath: eventsPath,
          sourceMtimeMs: st.mtimeMs,
          sourceSha256: sha,
          load: async () => parseCopilotCliEvents(eventsPath, buf.toString("utf8"), meta),
        };
      }
    }
  }
}

function readWorkspacePath(workspaceJsonPath: string): string {
  if (!existsSync(workspaceJsonPath)) return "";
  try {
    const obj = JSON.parse(readFileSync(workspaceJsonPath, "utf8"));
    const u: string = obj.folder ?? obj.workspace ?? "";
    if (!u) return "";
    return u.startsWith("file://") ? decodeURIComponent(u.slice("file://".length)) : u;
  } catch { return ""; }
}

function parseCopilotJson(sourcePath: string, content: string, workspacePath: string): NormalizedSession {
  const obj = JSON.parse(content);
  const fileBase = basename(sourcePath, ".json");
  const sessionId = fileBase;
  const requests = Array.isArray(obj.requests) ? obj.requests : [];
  const customTitle = typeof obj.customTitle === "string" ? obj.customTitle.trim() : "";
  return buildSessionFromRequests(sourcePath, sessionId, requests, workspacePath, customTitle);
}

/**
 * chatSessions/<id>.jsonl is a *live state log* with a rolling-window snapshot
 * pattern, NOT a complete conversation transcript. We discovered this on
 * 2026-05-22 after vibebook 0.5/0.6 was found to only capture the LAST turn
 * (~5–8% of the actual conversation) on multi-turn Copilot agent sessions.
 *
 * Event schema:
 *   - kind=0 (first line): initial state with v.requests (usually `[]`).
 *   - kind=1: replace a top-level state path. We retain the latest
 *     `customTitle`; unrelated state (inputState, responderUsername) is ignored.
 *   - kind=2 with k=["requests"]: VS Code's snapshot is a 1-element array
 *     containing only the *latest* turn. But the conceptual `requests` array
 *     grows monotonically across turns — subsequent patches reference
 *     k=["requests", N, ...] where N is the chronological turn index (0, 1, 2…).
 *     So we APPEND v[0] to our growing turns list rather than replacing.
 *   - kind=2 with k=["requests", N, "response"]: REPLACE the response array of
 *     turn N. Each patch is a full replacement (not a delta), so the last
 *     such patch for any given N wins.
 *   - kind=2 with k=["requests", N]: replace turn N entirely.
 *   - kind=2 with k=["requests", N, ...deep path]: deep-set into turn N.
 */
function parseCopilotChatSessionsJsonl(sourcePath: string, content: string, workspacePath: string): NormalizedSession {
  const fileBase = basename(sourcePath, ".jsonl");
  let sessionId = fileBase;
  let customTitle = "";
  const turns: any[] = [];
  const lines = content.split("\n");
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let obj: any;
    try { obj = JSON.parse(s); } catch { continue; }

    if (obj?.kind === 0 && obj?.v) {
      if (typeof obj.v.sessionId === "string" && obj.v.sessionId) sessionId = obj.v.sessionId;
      if (typeof obj.v.customTitle === "string") customTitle = obj.v.customTitle.trim();
      if (Array.isArray(obj.v.requests)) {
        // Initial state — seed turns from whatever was already in v.requests
        for (const r of obj.v.requests) turns.push(r);
      }
      continue;
    }

    if (obj?.kind === 1 &&
        Array.isArray(obj.k) && obj.k.length === 1 && obj.k[0] === "customTitle") {
      customTitle = typeof obj.v === "string" ? obj.v.trim() : "";
      continue;
    }

    if (obj?.kind !== 2 || !Array.isArray(obj.k) || obj.k[0] !== "requests") continue;

    if (obj.k.length === 1 && Array.isArray(obj.v)) {
      // Snapshot event. v is a rolling window (typically a single element).
      // Append each element to grow our chronological turn list.
      for (const r of obj.v) turns.push(r);
    } else if (obj.k.length >= 2 && typeof obj.k[1] === "number") {
      const idx = obj.k[1] as number;
      // Grow sparsely if the patch references a turn we haven't seen yet
      // (defensive — in well-formed logs the snapshot precedes the patch).
      while (turns.length <= idx) turns.push({});
      if (obj.k.length === 2) {
        turns[idx] = obj.v;
      } else {
        let cur: any = turns[idx];
        if (cur === undefined || cur === null) { cur = {}; turns[idx] = cur; }
        for (let i = 2; i < obj.k.length - 1; i++) {
          const seg = obj.k[i];
          if (cur[seg] === undefined) cur[seg] = typeof obj.k[i + 1] === "number" ? [] : {};
          cur = cur[seg];
        }
        cur[obj.k[obj.k.length - 1]] = obj.v;
      }
    }
  }
  return buildSessionFromRequests(sourcePath, sessionId, turns, workspacePath, customTitle);
}

function buildSessionFromRequests(
  sourcePath: string,
  sessionId: string,
  requests: any[],
  workspacePath: string,
  customTitle = "",
): NormalizedSession {
  const messages: SessionMessage[] = [];
  let startedAt = "";
  let endedAt = "";

  for (const r of requests) {
    if (!r) continue;
    const ts = typeof r.timestamp === "number" ? new Date(r.timestamp).toISOString() : undefined;
    if (ts) { if (!startedAt) startedAt = ts; endedAt = ts; }
    const userTextRaw = r?.message?.text;
    if (typeof userTextRaw === "string" && userTextRaw) {
      const userText = sanitizeMessageText(userTextRaw);
      if (userText) messages.push({ role: "user", text: userText, timestamp: ts, raw: r.message });
    }
    const respParts = Array.isArray(r.response) ? r.response : [];
    const { text: rawText, reasoning: rawReasoning, contentBlocks } = extractCopilotResponseParts(respParts);
    const text = sanitizeMessageText(rawText);
    const reasoning = sanitizeMessageText(rawReasoning);
    if (text || reasoning || contentBlocks.length > 0) {
      const msg: SessionMessage = { role: "assistant", text, timestamp: ts, raw: respParts };
      if (reasoning) msg.reasoning = reasoning;
      if (contentBlocks.length > 0) msg.contentBlocks = contentBlocks;
      messages.push(msg);
    }
  }

  const firstUser = messages.find((m) => m.role === "user")?.text ?? "";
  const shortId = sessionId.slice(0, 8);
  const { slug, display } = deriveSlug(customTitle || firstUser || shortId);

  return {
    tool: "copilot",
    sessionId,
    shortId,
    project: cachedProjectSlug(workspacePath),
    projectRaw: workspacePath,
    startedAt: startedAt || new Date(0).toISOString(),
    endedAt: endedAt || new Date(0).toISOString(),
    nameSlug: slug,
    displayName: display,
    messages,
    sourcePath,
  };
}

/**
 * Pull text + reasoning + tool calls out of a Copilot response parts array.
 *
 * Response part kinds observed (chatSessions format):
 *   - markdownContent → visible assistant text (.content.value)
 *   - thinking        → reasoning (.value)
 *   - toolInvocationSerialized → tool call (.toolId + .pastTenseMessage / .invocationMessage)
 *   - textEditGroup, inlineReference, mcpServersStarting, progressTaskSerialized → UI noise, drop
 *   - null / no-kind  → drop
 *
 * Tool *results* are NOT captured by VS Code in chatSessions — only the
 * invocation marker. So tool blocks carry a placeholder result indicating
 * the result is unavailable from the source.
 */
function extractCopilotResponseParts(parts: any[]): {
  text: string;
  reasoning: string;
  contentBlocks: ContentBlock[];
} {
  const texts: string[] = [];
  const reasonings: string[] = [];
  const blocks: ContentBlock[] = [];
  for (const p of parts) {
    if (!p || typeof p !== "object") continue;
    const k = p.kind;
    if (k === "markdownContent") {
      const v = typeof p?.content?.value === "string" ? p.content.value : "";
      if (v) { texts.push(v); blocks.push({ type: "text", text: v }); }
    } else if (k === "thinking") {
      const v = typeof p?.value === "string" ? p.value : "";
      if (v) { reasonings.push(v); blocks.push({ type: "thinking", thinking: v }); }
    } else if (k === "toolInvocationSerialized") {
      const toolId = typeof p?.toolId === "string" ? p.toolId : "tool";
      const past = p?.pastTenseMessage?.value;
      const cur = p?.invocationMessage?.value;
      const label = (typeof past === "string" && past) || (typeof cur === "string" && cur) || "";
      const input = p?.toolSpecificData ?? {};
      const block: ContentBlock = { type: "tool_use", name: toolId, input };
      if (typeof p?.toolCallId === "string") block.id = p.toolCallId;
      blocks.push(block);
      if (label) blocks.push({ type: "tool_result", content: label });
    }
    // textEditGroup / inlineReference / mcpServersStarting / progressTaskSerialized
    // are UI / streaming-state noise and intentionally dropped.
  }
  return {
    text: texts.join("\n"),
    reasoning: reasonings.join("\n"),
    contentBlocks: blocks,
  };
}

function parseCopilotTranscript(sourcePath: string, content: string, workspacePath: string): NormalizedSession {
  const fileBase = basename(sourcePath, ".jsonl");
  let sessionId = fileBase;
  const messages: SessionMessage[] = [];
  let startedAt = "";
  let endedAt = "";

  const lines = content.split("\n");
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let obj: any;
    try { obj = JSON.parse(s); } catch { continue; }
    const t = obj?.type;
    const ts = typeof obj?.timestamp === "string" ? obj.timestamp : undefined;
    if (ts) { if (!startedAt) startedAt = ts; endedAt = ts; }

    if (t === "session.start") {
      const sid = obj?.data?.sessionId;
      if (typeof sid === "string" && sid) sessionId = sid;
      continue;
    }
    if (t === "user.message") {
      const raw = typeof obj?.data?.content === "string" ? obj.data.content : "";
      const text = sanitizeMessageText(raw);
      if (text) messages.push({ role: "user", text, timestamp: ts, raw: obj });
      continue;
    }
    if (t === "assistant.message") {
      const rawText = typeof obj?.data?.content === "string" ? obj.data.content : "";
      const rawReasoning = typeof obj?.data?.reasoningText === "string" ? obj.data.reasoningText : "";
      const text = sanitizeMessageText(rawText);
      const reasoning = sanitizeMessageText(rawReasoning);
      // tool requests are intentionally NOT included — memarium summarizes
      // intent + outcome, not tool traces. Drop the message only when both
      // text AND reasoning are empty.
      if (text || reasoning) {
        const msg: SessionMessage = { role: "assistant", text, timestamp: ts, raw: obj };
        if (reasoning) msg.reasoning = reasoning;
        messages.push(msg);
      }
      continue;
    }
    if (t === "tool.execution_start" || t === "tool.execution_complete") {
      // Drop tool execution events entirely — same rationale as above.
      continue;
    }
  }

  const firstUser = messages.find((m) => m.role === "user")?.text ?? "";
  const { slug, display } = deriveSlug(firstUser);
  const shortId = sessionId.slice(0, 8);

  return {
    tool: "copilot",
    sessionId,
    shortId,
    project: cachedProjectSlug(workspacePath),
    projectRaw: workspacePath,
    startedAt: startedAt || new Date(0).toISOString(),
    endedAt: endedAt || new Date(0).toISOString(),
    nameSlug: slug,
    displayName: display,
    messages,
    sourcePath,
  };
}

export interface CopilotCliWorkspaceMeta {
  id: string;
  cwd: string;
  gitRoot: string;
  clientName: string;
  name: string;
}

export function readCopilotWorkspaceYaml(yamlPath: string): CopilotCliWorkspaceMeta {
  const empty: CopilotCliWorkspaceMeta = {
    id: "",
    cwd: "",
    gitRoot: "",
    clientName: "",
    name: "",
  };
  if (!existsSync(yamlPath)) return empty;
  let content: string;
  try { content = readFileSync(yamlPath, "utf8"); } catch { return empty; }
  return parseCopilotWorkspaceYaml(content);
}

/** Lightweight parser for `~/.copilot/session-state/<id>/workspace.yaml`.
 *  Handles plain scalars, single/double quoted strings, and `|` / `|-` / `>`
 *  indented block scalars without pulling in a YAML dependency. */
export function parseCopilotWorkspaceYaml(content: string): CopilotCliWorkspaceMeta {
  const kv = new Map<string, string>();
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const rawVal = m[2]!.trim();
    if (/^[|>][+-]?$/.test(rawVal)) {
      const blockLines: string[] = [];
      let baseIndent = -1;
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (next.trim() === "") {
          blockLines.push("");
          i++;
          continue;
        }
        const indentMatch = /^( +)/.exec(next);
        if (!indentMatch) break;
        const indent = indentMatch[1]!.length;
        if (baseIndent < 0) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(next.slice(baseIndent));
        i++;
      }
      kv.set(key, blockLines.join("\n").trim());
    } else {
      kv.set(key, unquoteYamlScalar(rawVal));
    }
  }
  return {
    id: kv.get("id") ?? "",
    cwd: kv.get("cwd") ?? "",
    gitRoot: kv.get("git_root") ?? "",
    clientName: kv.get("last_client_name") || kv.get("client_name") || "",
    name: kv.get("name") ?? "",
  };
}

function unquoteYamlScalar(s: string): string {
  if (!s || s === "null" || s === "~") return "";
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  return s;
}

export function isAutomatedCopilotCliSession(meta: CopilotCliWorkspaceMeta): boolean {
  const client = meta.clientName.trim().toLowerCase();
  if (!client || INTERACTIVE_COPILOT_CLIENTS.has(client)) return false;
  // Automated background runners executing without a real project directory
  // (`cwd: /` or empty) generate single-turn machine prompts that pollute user sessions.
  const cwd = (meta.gitRoot || meta.cwd).trim();
  return cwd === "/" || cwd === "";
}

export function parseCopilotCliEvents(
  sourcePath: string,
  content: string,
  meta: CopilotCliWorkspaceMeta,
): NormalizedSession {
  let sessionId = meta.id || basename(join(sourcePath, ".."));
  let workspacePath = meta.gitRoot || meta.cwd || "";
  const messages: SessionMessage[] = [];
  let startedAt = "";
  let endedAt = "";
  const knownToolCalls = new Set<string>();

  for (const line of content.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    let obj: any;
    try { obj = JSON.parse(s); } catch { continue; }
    const t = obj?.type;
    const ts = typeof obj?.timestamp === "string" ? obj.timestamp : undefined;
    if (ts) { if (!startedAt) startedAt = ts; endedAt = ts; }

    if (t === "session.start") {
      const sid = obj?.data?.sessionId;
      if (typeof sid === "string" && sid) sessionId = sid;
      if (!workspacePath) {
        const ctxCwd = obj?.data?.context?.cwd;
        if (typeof ctxCwd === "string" && ctxCwd) workspacePath = ctxCwd;
      }
      continue;
    }

    if (t === "user.message") {
      // Subagent task dispatches appear as user.message rows tagged with a
      // top-level `agentId` or `data.parentToolCallId`. Skip them so subagent
      // prompts are never misattributed as human user turns.
      if (obj?.agentId || obj?.data?.parentToolCallId) continue;
      const raw = typeof obj?.data?.content === "string" ? obj.data.content : "";
      const text = sanitizeMessageText(raw);
      if (text) {
        messages.push({
          role: "user",
          text,
          timestamp: ts,
          raw: obj,
          contentBlocks: [{ type: "text", text }],
        });
      }
      continue;
    }

    if (t === "assistant.message") {
      // Skip subagent-scoped assistant messages if tagged with agentId/parentToolCallId.
      if (obj?.agentId || obj?.data?.parentToolCallId) continue;
      const rawText = typeof obj?.data?.content === "string" ? obj.data.content : "";
      const rawReasoning = typeof obj?.data?.reasoningText === "string" ? obj.data.reasoningText : "";
      const text = sanitizeMessageText(rawText);
      const reasoning = sanitizeMessageText(rawReasoning);

      const blocks: ContentBlock[] = [];
      if (reasoning) blocks.push({ type: "thinking", thinking: reasoning });
      if (text) blocks.push({ type: "text", text });

      const toolReqs = Array.isArray(obj?.data?.toolRequests) ? obj.data.toolRequests : [];
      for (const req of toolReqs) {
        if (!req || typeof req !== "object") continue;
        const name = typeof req.name === "string" ? req.name : "";
        if (!name) continue;
        const id = typeof req.toolCallId === "string" ? req.toolCallId : undefined;
        if (id) knownToolCalls.add(id);
        let input: unknown = req.arguments ?? {};
        if (typeof input === "string") {
          try { input = JSON.parse(input); } catch { /* keep raw string */ }
        }
        if (name === "apply_patch" && typeof input === "string") {
          input = { patch: input };
        }
        blocks.push({
          type: "tool_use",
          name,
          input,
          ...(id ? { id } : {}),
        });
      }

      if (blocks.length > 0) {
        const msg: SessionMessage = {
          role: "assistant",
          text,
          timestamp: ts,
          raw: obj,
          contentBlocks: blocks,
        };
        if (reasoning) msg.reasoning = reasoning;
        messages.push(msg);
      }
      continue;
    }

    if (t === "tool.execution_complete") {
      if (obj?.agentId || obj?.data?.parentToolCallId) continue;
      const callId = typeof obj?.data?.toolCallId === "string" ? obj.data.toolCallId : undefined;
      // Only attach tool results belonging to top-level toolRequests we recorded
      // (avoids pulling in subagent tool outputs when parentToolCallId is omitted).
      if (callId && knownToolCalls.size > 0 && !knownToolCalls.has(callId)) continue;
      const resContent = extractCopilotToolResult(obj?.data?.result ?? obj?.data?.error);
      if (!resContent) continue;
      messages.push({
        role: "tool",
        text: "",
        timestamp: ts,
        contentBlocks: [{
          type: "tool_result",
          content: resContent,
          ...(callId ? { toolUseId: callId } : {}),
        }],
      });
    }
  }

  const firstUser = messages.find((m) => m.role === "user")?.text ?? "";
  const shortId = sessionId.slice(0, 8);
  const title = cleanCopilotCliTitle(meta.name) || firstUser || shortId;
  const { slug, display } = deriveSlug(title);

  return {
    tool: "copilot",
    sessionId,
    shortId,
    project: cachedProjectSlug(workspacePath),
    projectRaw: workspacePath,
    startedAt: startedAt || new Date(0).toISOString(),
    endedAt: endedAt || new Date(0).toISOString(),
    nameSlug: slug,
    displayName: display,
    messages,
    sourcePath,
  };
}

function cleanCopilotCliTitle(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  // workspace.yaml `name` can be a multi-line prompt; take the first non-empty line.
  const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
  return firstLine;
}

function extractCopilotToolResult(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const row = value as Record<string, unknown>;
  if (typeof row.content === "string") return row.content;
  if (typeof row.detailedContent === "string") return row.detailedContent;
  if (typeof row.message === "string") return row.message;
  try { return JSON.stringify(row, null, 2); } catch { return ""; }
}
