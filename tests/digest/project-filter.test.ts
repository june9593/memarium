import { describe, it, expect } from "vitest";
import { isRealProjectPath } from "../../src/digest/project-filter.js";

describe("isRealProjectPath", () => {
  it("accepts normal project slugs", () => {
    expect(isRealProjectPath("code-memvc")).toBe(true);
    expect(isRealProjectPath("acme-web")).toBe(true);
  });
  it("rejects worktree paths", () => {
    expect(isRealProjectPath(".worktrees-e5f6a7b8-5678-4000-8000-56789abcdef0")).toBe(false);
  });
  it("rejects workspace.json-derived names", () => {
    expect(isRealProjectPath("1747378825021-workspace.json")).toBe(false);
    expect(isRealProjectPath("commands-pew.code-workspace")).toBe(false);
  });
  it("rejects workspaceStorage hash dirs", () => {
    expect(isRealProjectPath("User-workspaceStorage")).toBe(false);
  });
  it("rejects sentinel values", () => {
    expect(isRealProjectPath("")).toBe(false);
    expect(isRealProjectPath("root")).toBe(false);
    expect(isRealProjectPath("home")).toBe(false);
  });
  it("rejects long-numeric prefixed names", () => {
    expect(isRealProjectPath("1747378825021-something")).toBe(false);
  });
});
