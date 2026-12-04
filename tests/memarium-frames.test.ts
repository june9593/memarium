import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collapseMemariumFrames, memariumMarker, writeSession } from "../src/writer.js";
import type { NormalizedSession } from "../src/types.js";

const P0 = memariumMarker("primer", "start"), P1 = memariumMarker("primer", "end");
const R0 = memariumMarker("recall", "start"), R1 = memariumMarker("recall", "end");

describe("Memarium frames", () => {
  it("collapses a bare frame and a JSON-member frame, keeping the text around them", () => {
    const hook = ["before", P0, "## Project memory", "- **Use pnpm**", P1, "after"].join("\n");
    expect(collapseMemariumFrames(hook)).toBe("before\n[memarium primer omitted]\nafter");
    const json = JSON.stringify({ memarium: R0, entries: [{ title: "Use pnpm" }], memariumEnd: R1 }, null, 2);
    expect(collapseMemariumFrames(json)).toBe("{\n[memarium recall omitted]\n}");
  });

  it("leaves inline, indented, quoted, unpaired and mismatched markers unchanged", () => {
    const kept = [
      `See \`${P0}\` … \`${P1}\` in the docs.`,
      [`  ${P0}`, "indented primer body", `  ${P1}`].join("\n"),
      [`"${R0}",`, "string literals in code", `"${R1}"`].join("\n"),
      [P0, "never closed"].join("\n"),
      [P0, "start and end disagree", R1].join("\n"),
    ];
    for (const text of kept) expect(collapseMemariumFrames(text)).toBe(text);
  });

  it("keeps a truncated frame and the log after it; collapses only the complete frame", () => {
    const cut = ["{", `  "memarium": "${R0}",`, `  "entries": [{ "title": "CUT-OFF`, "build log 1", "build log 2"];
    const full = ["{", `  "memarium": "${R0}",`, `  "entries": [],`, `  "memariumEnd": "${R1}"`, "}"];
    expect(collapseMemariumFrames([...cut, ...full].join("\n")))
      .toBe([...cut, "{", "[memarium recall omitted]", "}"].join("\n"));
  });

  describe("writeSession", () => {
    let root: string;
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), "memarium-frames-")); });
    afterEach(() => { rmSync(root, { recursive: true, force: true }); });

    it("renders Memarium's own output as placeholders and keeps the conversation", () => {
      // Over the truncation threshold, with the frame past the kept head lines:
      // it must collapse before truncation, or its tail would leak.
      const recalled = Array.from({ length: 400 }, (_, i) => `  "s${i}": "RECALLED-MEMORY ${"x".repeat(60)}",`);
      const toolOutput = [...Array.from({ length: 40 }, (_, i) => `build line ${i}`),
        "{", `  "memarium": "${R0}",`, ...recalled, `  "memariumEnd": "${R1}"`, "}"].join("\n");
      const session: NormalizedSession = {
        tool: "claude", sessionId: "frame-0001", shortId: "frame-00", project: "demo", projectRaw: "/tmp/demo",
        nameSlug: "frames", displayName: "frames", sourcePath: join(root, "source.jsonl"),
        startedAt: "2026-12-01T00:00:00Z", endedAt: "2026-12-01T00:00:00Z",
        messages: [
          { role: "user", text: "Fix the flaky test",
            contentBlocks: [{ type: "text", text: [P0, "INJECTED-PRIMER rule", P1, "Fix the flaky test"].join("\n") }] },
          { role: "user", text: "", contentBlocks: [{ type: "tool_result", content: toolOutput }] },
        ],
      };
      const md = readFileSync(join(root, writeSession(root, session).md), "utf8");
      expect(md).toContain("[memarium primer omitted]\nFix the flaky test");
      expect(md).toContain("build line 0\n");
      expect(md).toContain("build line 39\n{\n[memarium recall omitted]\n}");
      expect(md).not.toMatch(/INJECTED-PRIMER|RECALLED-MEMORY|truncated/);
    });
  });
});
