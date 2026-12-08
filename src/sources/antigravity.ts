import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DiscoveredSession, SourceAdapter } from "./base.js";
import type { ContentBlock, NormalizedSession, SessionMessage } from "../types.js";
import { deriveSlug } from "../slug.js";
import { cachedProjectSlug } from "../project-identity.js";
import { withSqliteReadOnly, type SqliteRow } from "../sqlite-reader.js";
import {
  inferProjectFromContent,
  listKnownProjectRoots,
  MIN_CONFIDENCE,
} from "../content-project-inference.js";

const ANTIGRAVITY_FINGERPRINT_VERSION = "antigravity-v2";

/** Internal Antigravity UI-status tools that carry no coding/domain signal. */
const NOISE_TOOLS = new Set(["update_focus", "update_steps"]);

let cachedRoots: { path: string }[] | null = null;
function getRoots(): { path: string }[] {
  if (cachedRoots === null) cachedRoots = listKnownProjectRoots();
  return cachedRoots;
}

export function defaultAntigravityRoots(): string[] {
  return [
    join(homedir(), ".gemini", "antigravity"),
    join(homedir(), ".gemini", "antigravity-cli"),
  ];
}

export interface AntigravitySummaryMeta {
  conversationId: string;
  title: string;
  workspacePath: string;
  projectId: string;
  source: string;
  isSubagent: boolean;
}

interface CandidateSession {
  conversationId: string;
  sourcePath: string;
  sourceMtimeMs: number;
  meta: AntigravitySummaryMeta | null;
}

export class AntigravityAdapter implements SourceAdapter {
  readonly name = "antigravity" as const;
  private readonly roots: string[];

  constructor(roots: string[] = defaultAntigravityRoots()) {
    this.roots = roots;
  }

  async *discover(): AsyncIterable<DiscoveredSession> {
    const selected = new Map<string, CandidateSession>();

    for (const root of this.roots) {
      if (!existsSync(root)) continue;
      const brainRoot = join(root, "brain");
      if (!existsSync(brainRoot)) continue;

      const dbPath = join(root, "conversation_summaries.db");
      const metaLoaded = await loadAntigravityMetadata(dbPath);
      // Fail closed when conversation_summaries.db exists on disk but could not
      // be read (e.g. Node <22.13 without node:sqlite or locked/corrupt DB):
      // without the DB we cannot distinguish subagent conversations from real
      // user sessions and would leak hundreds of subagents into raw_sessions/.
      if (metaLoaded === null) continue;
      const { summaries, childIds } = metaLoaded;

      let entries;
      try {
        entries = readdirSync(brainRoot, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const conversationId = entry.name;
        const meta = summaries.get(conversationId) ?? null;
        if (childIds.has(conversationId) || meta?.isSubagent) continue;

        const logsDir = join(brainRoot, conversationId, ".system_generated", "logs");
        const fullPath = join(logsDir, "transcript_full.jsonl");
        const compactPath = join(logsDir, "transcript.jsonl");
        const sourcePath = existsSync(fullPath)
          ? fullPath
          : (existsSync(compactPath) ? compactPath : "");
        if (!sourcePath) continue;

        let st;
        try {
          st = statSync(sourcePath);
        } catch {
          continue;
        }
        if (st.size === 0) continue;

        const candidate: CandidateSession = {
          conversationId,
          sourcePath,
          sourceMtimeMs: st.mtimeMs,
          meta,
        };
        const existing = selected.get(conversationId);
        if (!existing || candidate.sourceMtimeMs > existing.sourceMtimeMs) {
          selected.set(conversationId, candidate);
        }
      }
    }

    const ordered = [...selected.values()].sort((a, b) =>
      a.conversationId.localeCompare(b.conversationId),
    );
    for (const candidate of ordered) {
      let content: string;
      let sourceMtimeMs: number;
      try {
        content = readFileSync(candidate.sourcePath, "utf8");
        sourceMtimeMs = statSync(candidate.sourcePath).mtimeMs;
      } catch {
        continue;
      }
      const metaKey = JSON.stringify({
        title: candidate.meta?.title ?? "",
        workspacePath: candidate.meta?.workspacePath ?? "",
        projectId: candidate.meta?.projectId ?? "",
      });
      const sha = createHash("sha256")
        .update(content)
        .update("\0")
        .update(metaKey)
        .update(`\0${ANTIGRAVITY_FINGERPRINT_VERSION}`)
        .digest("hex");

      yield {
        sourcePath: candidate.sourcePath,
        sourceMtimeMs,
        sourceSha256: sha,
        load: async () =>
          parseAntigravityTranscript(
            candidate.sourcePath,
            candidate.conversationId,
            content,
            candidate.meta,
            sourceMtimeMs,
          ),
      };
    }
  }
}

async function loadAntigravityMetadata(dbPath: string): Promise<{
  summaries: Map<string, AntigravitySummaryMeta>;
  childIds: Set<string>;
} | null> {
  const summaries = new Map<string, AntigravitySummaryMeta>();
  const childIds = new Set<string>();

  if (!existsSync(dbPath)) {
    return { summaries, childIds };
  }

  const ok = await withSqliteReadOnly(dbPath, (query) => {
    const tables = new Set(
      query("SELECT name FROM sqlite_master WHERE type='table'").map((r) => str(r.name)),
    );

    if (tables.has("conversation_parents")) {
      for (const row of query("SELECT conversation_id FROM conversation_parents")) {
        const cid = str(row.conversation_id);
        if (cid) childIds.add(cid);
      }
    }

    if (tables.has("conversation_summaries")) {
      const cols = new Set(
        query("PRAGMA table_info(conversation_summaries)").map((r) => str(r.name)),
      );
      if (cols.has("conversation_id")) {
        const selectCols = [
          "conversation_id",
          cols.has("title") ? "title" : "'' AS title",
          cols.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
          cols.has("project_id") ? "project_id" : "'' AS project_id",
          cols.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
          cols.has("nesting_depth") ? "nesting_depth" : "0 AS nesting_depth",
          cols.has("source") ? "source" : "'' AS source",
        ];
        for (const row of query(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`) as SqliteRow[]) {
          const cid = str(row.conversation_id);
          if (!cid) continue;
          const parentId = str(row.parent_conversation_id);
          const nestingDepth = Number(row.nesting_depth ?? 0);
          const isSubagent = Boolean(parentId) || (Number.isFinite(nestingDepth) && nestingDepth > 0);
          if (isSubagent) childIds.add(cid);
          summaries.set(cid, {
            conversationId: cid,
            title: str(row.title).trim(),
            workspacePath: parseFirstWorkspaceUri(str(row.workspace_uris)),
            projectId: str(row.project_id).trim(),
            source: str(row.source).trim(),
            isSubagent,
          });
        }
      }
    }
    return true;
  }, { warnIfUnavailable: true });

  if (ok === null) return null;
  return { summaries, childIds };
}

export function parseFirstWorkspaceUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let uris: string[] = [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        uris = parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
      }
    } catch {
      /* fall through */
    }
  } else {
    uris = [trimmed];
  }
  for (const uri of uris) {
    if (uri.startsWith("file://")) {
      try {
        // Handle Windows drive URIs (`file:///C:/...`) reliably across platforms.
        const isWinDrive = /^file:\/\/\/[A-Za-z]:[\\/]/.test(uri);
        return isWinDrive
          ? fileURLToPath(uri, { windows: true })
          : fileURLToPath(uri);
      } catch {
        try {
          return decodeURIComponent(uri.slice("file://".length));
        } catch {
          return uri.slice("file://".length);
        }
      }
    }
    if (uri.startsWith("/") || /^[A-Za-z]:[\\/]/.test(uri)) return uri;
  }
  return "";
}

export function extractAntigravityUserText(raw: string): string {
  if (!raw) return "";
  // Prefer explicit <USER_REQUEST>...</USER_REQUEST> body when present,
  // stripping wrapper metadata tags injected by Antigravity.
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  let text = reqMatch ? reqMatch[1]! : raw;
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "");
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "");
  text = text.replace(/<SYSTEM_NOTIFICATION>[\s\S]*?<\/SYSTEM_NOTIFICATION>/gi, "");
  return text.trim();
}

function cleanGenericToolOutput(raw: string): string {
  // Antigravity GENERIC tool outputs often start with duplicated
  // `Created At: ...\nCompleted At: ...\n` lines.
  const lines = raw.split("\n");
  let start = 0;
  while (
    start < lines.length &&
    /^(?:Created At|Completed At):\s+\d{4}-\d{2}-\d{2}T/.test(lines[start]!.trim())
  ) {
    start++;
  }
  return lines.slice(start).join("\n").trim();
}

export function parseAntigravityTranscript(
  sourcePath: string,
  conversationId: string,
  content: string,
  meta: AntigravitySummaryMeta | null = null,
  sourceMtimeMs: number = Date.now(),
): NormalizedSession {
  const messages: SessionMessage[] = [];
  let startedAt = "";
  let endedAt = "";
  // Queue of pending tool call IDs emitted by the most recent PLANNER_RESPONSE
  // so subsequent GENERIC steps can correlate 1:1 with their tool_use blocks.
  const pendingToolCalls: { id: string; ignored: boolean }[] = [];

  const lines = content.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx]!.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const stepType = str(obj.type);
    const ts = validIsoTimestamp(obj.created_at);
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    if (stepType === "USER_INPUT") {
      pendingToolCalls.length = 0;
      const text = extractAntigravityUserText(str(obj.content));
      if (!text) continue;
      messages.push({
        role: "user",
        text,
        timestamp: ts,
        contentBlocks: [{ type: "text", text }],
      });
      continue;
    }

    if (stepType === "PLANNER_RESPONSE") {
      pendingToolCalls.length = 0;
      const thinking = str(obj.thinking).trim();
      const text = str(obj.content).trim();
      const blocks: ContentBlock[] = [];
      if (thinking) blocks.push({ type: "thinking", thinking });
      if (text) blocks.push({ type: "text", text });

      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const stepIndex = typeof obj.step_index === "number" ? obj.step_index : idx;
      for (let tIdx = 0; tIdx < toolCalls.length; tIdx++) {
        const tc = toolCalls[tIdx];
        if (!tc || typeof tc !== "object") continue;
        const row = tc as Record<string, unknown>;
        const name = str(row.name);
        if (!name) continue;
        const callId = str(row.id) || `ag-${stepIndex}-${tIdx}`;
        const ignored = NOISE_TOOLS.has(name);
        pendingToolCalls.push({ id: callId, ignored });
        if (ignored) continue;
        blocks.push({
          type: "tool_use",
          name,
          input: row.args ?? row.arguments ?? {},
          id: callId,
        });
      }

      if (blocks.length > 0) {
        const msg: SessionMessage = {
          role: "assistant",
          text,
          timestamp: ts,
          contentBlocks: blocks,
        };
        if (thinking) msg.reasoning = thinking;
        messages.push(msg);
      }
      continue;
    }

    if (stepType === "GENERIC") {
      const paired = pendingToolCalls.shift();
      if (paired?.ignored) continue;
      const rawOut = str(obj.content) || str(obj.error);
      const cleaned = cleanGenericToolOutput(rawOut);
      if (!cleaned) continue;
      messages.push({
        role: "tool",
        text: "",
        timestamp: ts,
        contentBlocks: [{
          type: "tool_result",
          content: cleaned,
          ...(paired ? { toolUseId: paired.id } : {}),
        }],
      });
    }
  }

  const fallbackTime =
    Number.isFinite(sourceMtimeMs) && sourceMtimeMs > 0
      ? new Date(sourceMtimeMs).toISOString()
      : new Date(0).toISOString();

  const workspacePath = meta?.workspacePath ?? "";
  let project = workspacePath ? cachedProjectSlug(workspacePath) : "outside-of-project";
  let projectInferredFrom: "content" | undefined;
  let cwdProject: string | undefined;

  if (!workspacePath) {
    const inference = inferProjectFromContent(messages, getRoots());
    if (inference.inferredProject && inference.confidence >= MIN_CONFIDENCE) {
      cwdProject = project;
      project = inference.inferredProject;
      projectInferredFrom = "content";
    }
  }

  const firstUser = messages.find((m) => m.role === "user")?.text ?? "";
  const shortId = conversationId.slice(0, 8);
  const titleCandidate = (meta?.title ?? "").trim() || firstUser || shortId;
  const { slug, display } = deriveSlug(titleCandidate);

  const out: NormalizedSession = {
    tool: "antigravity",
    sessionId: conversationId,
    shortId,
    project,
    projectRaw: workspacePath,
    startedAt: startedAt || fallbackTime,
    endedAt: endedAt || startedAt || fallbackTime,
    nameSlug: slug,
    displayName: display,
    messages,
    sourcePath,
  };
  if (projectInferredFrom) {
    out.projectInferredFrom = projectInferredFrom;
    out.cwdProject = cwdProject;
  }
  return out;
}

function validIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
