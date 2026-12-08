import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export type SqliteRow = Record<string, unknown>;

type NodeSqliteModule = {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { all(...params: unknown[]): SqliteRow[] };
    close(): void;
  };
};

let cachedNodeSqlite: NodeSqliteModule | null | undefined;

async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  // Silence Node's ExperimentalWarning for the built-in `node:sqlite` module
  // during import so `memarium sync` keeps clean CLI output on Node 22-24.
  const origEmitWarning = process.emitWarning;
  const filteredEmitWarning: typeof process.emitWarning = ((
    warning: string | Error,
    ...rest: unknown[]
  ) => {
    const msg = typeof warning === "string" ? warning : warning?.message ?? "";
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    if (
      msg.includes("SQLite is an experimental feature") ||
      (type === "ExperimentalWarning" && /sqlite/i.test(msg))
    ) {
      return;
    }
    return (origEmitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;

  process.emitWarning = filteredEmitWarning;
  try {
    // Dynamic string keeps TypeScript happy when @types/node predates node:sqlite.
    const specifier = "node:sqlite";
    const mod = (await import(/* @vite-ignore */ specifier)) as unknown as NodeSqliteModule;
    cachedNodeSqlite = mod && typeof mod.DatabaseSync === "function" ? mod : null;
  } catch {
    cachedNodeSqlite = null;
  } finally {
    process.emitWarning = origEmitWarning;
  }
  return cachedNodeSqlite;
}

/**
 * Execute a read-only SQLite query and return rows as plain objects.
 *
 * Uses Node's built-in `node:sqlite` (Node 22.5+) when available; falls back
 * to the system `sqlite3 -readonly -json` CLI on older Node versions (e.g. Node 20).
 * Never throws on locked/unreadable databases — returns `null` on failure so
 * callers can gracefully skip SQLite enrichment without aborting sync.
 */
export async function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  params: (string | number | null)[] = [],
): Promise<SqliteRow[] | null> {
  if (!existsSync(dbPath)) return null;

  const nodeSqlite = await loadNodeSqlite();
  if (nodeSqlite) {
    let db: ReturnType<NodeSqliteModule["DatabaseSync"]["prototype"]["prepare"]> extends never
      ? never
      : InstanceType<NodeSqliteModule["DatabaseSync"]> | null = null;
    try {
      db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      const stmt = db.prepare(sql);
      const rows = stmt.all(...params);
      return Array.isArray(rows) ? rows : [];
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  return queryViaCli(dbPath, interpolateParams(sql, params));
}

/**
 * Run multiple read-only queries against a single SQLite database handle when
 * `node:sqlite` is available, avoiding repeated open/close overhead.
 */
export async function withSqliteReadOnly<T>(
  dbPath: string,
  fn: (query: (sql: string, params?: (string | number | null)[]) => SqliteRow[]) => T,
): Promise<T | null> {
  if (!existsSync(dbPath)) return null;

  const nodeSqlite = await loadNodeSqlite();
  if (nodeSqlite) {
    let db: InstanceType<NodeSqliteModule["DatabaseSync"]> | null = null;
    try {
      db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      return fn((sql, params = []) => {
        const rows = db!.prepare(sql).all(...params);
        return Array.isArray(rows) ? rows : [];
      });
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  try {
    return fn((sql, params = []) => {
      const rows = queryViaCli(dbPath, interpolateParams(sql, params));
      if (rows === null) throw new Error("sqlite3 CLI query failed");
      return rows;
    });
  } catch {
    return null;
  }
}

function queryViaCli(dbPath: string, sql: string): SqliteRow[] | null {
  try {
    const res = spawnSync("sqlite3", ["-readonly", "-json", dbPath, sql], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 15_000,
    });
    if (res.status !== 0) return null;
    const out = (res.stdout ?? "").trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? (parsed as SqliteRow[]) : [];
  } catch {
    return null;
  }
}

function interpolateParams(sql: string, params: (string | number | null)[]): string {
  if (params.length === 0) return sql;
  let idx = 0;
  return sql.replace(/\?/g, () => {
    if (idx >= params.length) return "NULL";
    const val = params[idx++];
    if (val === null || val === undefined) return "NULL";
    if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
    return `'${String(val).replace(/'/g, "''")}'`;
  });
}
