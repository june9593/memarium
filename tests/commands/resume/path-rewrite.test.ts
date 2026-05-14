import { describe, it, expect } from "vitest";
import { rewriteJsonlPaths, type PathMap } from "../../../src/commands/resume/path-rewrite.js";

describe("rewriteJsonlPaths", () => {
  it("rewrites cwd field via pathMap", () => {
    const pathMap: PathMap = { "/home/bob": "/home/userB" };
    const input = JSON.stringify({ cwd: "/home/bob/code/my-app", type: "user" }) + "\n";
    const output = rewriteJsonlPaths(input, pathMap);
    expect(output).toContain('"cwd":"/home/userB/code/my-app"');
    expect(output).not.toContain("bob");
  });

  it("rewrites multiple occurrences across a multi-line jsonl", () => {
    const pathMap: PathMap = { "/home/bob": "/home/userB" };
    const input = [
      JSON.stringify({ cwd: "/home/bob/code/src", type: "user" }),
      JSON.stringify({ tool_input: { file_path: "/home/bob/code/src/main.cc" }, type: "tool_use" }),
      JSON.stringify({ tool_result: "Read /home/bob/code/src/main.cc:42" }),
    ].join("\n") + "\n";
    const output = rewriteJsonlPaths(input, pathMap);
    expect(output).toContain("/home/userB/code/src");
    expect(output).toContain("/home/userB/code/src/main.cc");
    expect(output).not.toMatch(/bob/);
  });

  it("longest-prefix wins when multiple pathMap entries could match", () => {
    const pathMap: PathMap = {
      "/home/bob": "/home/userB",
      "/home/bob/special": "/home/userB/SPECIAL",
    };
    const input = JSON.stringify({ cwd: "/home/bob/special/sub" }) + "\n";
    const output = rewriteJsonlPaths(input, pathMap);
    // Longer prefix wins → SPECIAL, not just userB/special
    expect(output).toContain("/home/userB/SPECIAL/sub");
  });

  it("with empty pathMap, returns input unchanged", () => {
    const input = JSON.stringify({ cwd: "/home/bob/code/my-app" }) + "\n";
    expect(rewriteJsonlPaths(input, {})).toBe(input);
  });

  it("doesn't double-rewrite when prefix appears in already-rewritten content", () => {
    const pathMap: PathMap = { "/home/bob": "/home/userB" };
    // Sneaky case: only matches at boundaries, not inside e.g. "/home/bob-archive/..."
    const input = JSON.stringify({ cwd: "/home/bob-archive/old" }) + "\n";
    const output = rewriteJsonlPaths(input, pathMap);
    // Should NOT match the "/home/bob" prefix because next char is "-" not "/"
    expect(output).toBe(input);
  });
});
