import { existsSync } from "node:fs";
import { createRequire } from "node:module";

export type SqliteRow = Record<string, unknown>;

type NodeSqliteModule = {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { all(...params: unknown[]): SqliteRow[] };
    close(): void;
  };
};

let cachedNodeSqlite: NodeSqliteModule | null | undefined;
let warnedUnavailable = false;

async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  // Silence Node's ExperimentalWarning for the built-in `node:sqlite` module
  // during load so `memarium sync` keeps clean CLI output on Node 22-24.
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
    // Prefer `createRequire` so bundlers / Vitest's SSR module runner do not
    // intercept or fail to resolve Node's built-in `node:sqlite`.
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as unknown as NodeSqliteModule;
    cachedNodeSqlite = mod && typeof mod.DatabaseSync === "function" ? mod : null;
  } catch {
    try {
      const specifier = "node:sqlite";
      const mod = (await import(/* @vite-ignore */ specifier)) as unknown as NodeSqliteModule;
      cachedNodeSqlite = mod && typeof mod.DatabaseSync === "function" ? mod : null;
    } catch {
      cachedNodeSqlite = null;
    }
  } finally {
    process.emitWarning = origEmitWarning;
  }
  return cachedNodeSqlite;
}

/**
 * Report whether Node's built-in `node:sqlite` (Node >=22.13 without flags)
 * is available in this runtime. When unavailable, logs a single-line notice
 * once per process if `warnIfUnavailable` is set.
 */
export async function isNodeSqliteAvailable(warnIfUnavailable = false): Promise<boolean> {
  const mod = await loadNodeSqlite();
  if (!mod && warnIfUnavailable && !warnedUnavailable) {
    warnedUnavailable = true;
    console.warn(
      "! node:sqlite is unavailable on this Node runtime (requires Node >=22.13); skipping SQLite-backed session sources.",
    );
  }
  return mod !== null;
}

/**
 * Run multiple read-only queries against a single SQLite database handle using
 * Node's built-in `node:sqlite`. Returns `null` when `node:sqlite` is
 * unavailable, the file does not exist, or opening/querying fails — callers
 * must treat `null` as "database unreadable" and fail closed where required.
 */
export async function withSqliteReadOnly<T>(
  dbPath: string,
  fn: (query: (sql: string, params?: (string | number | null)[]) => SqliteRow[]) => T,
  opts: { warnIfUnavailable?: boolean } = {},
): Promise<T | null> {
  if (!existsSync(dbPath)) return null;

  const nodeSqlite = await loadNodeSqlite();
  if (!nodeSqlite) {
    if (opts.warnIfUnavailable && !warnedUnavailable) {
      warnedUnavailable = true;
      console.warn(
        "! node:sqlite is unavailable on this Node runtime (requires Node >=22.13); skipping SQLite-backed session sources.",
      );
    }
    return null;
  }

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
