import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import guard, { actionMatch, skillLoaded, resolveSkillPath, loadGuardConfig, decide, logDecision } from "../index.ts";

// Minimal mock ExtensionAPI that records handlers by event name.
class MockExtensionAPI {
  handlers: Record<string, Array<(e: any, c: any) => Promise<any>>> = {};
  on(name: string, fn: (e: any, c: any) => Promise<any>) {
    (this.handlers[name] ??= []).push(fn);
  }
}

let tmpHome: string;
let tmpCwd: string;
const savedHome = process.env.HOME;
const savedConfig = process.env.PI_GUARD_GIT_SKILL_LOAD_CONFIG;
const savedKill = process.env.PI_GUARD_GIT_SKILL_LOAD;

function userConfigPath(): string {
  const dir = join(tmpHome, ".pi", "agent");
  mkdirSync(dir, { recursive: true });
  return join(dir, "pi-guard-git-skill-load.config.json");
}

function projectConfigPath(): string {
  mkdirSync(join(tmpCwd, ".pi"), { recursive: true });
  return join(tmpCwd, ".pi", "pi-guard-git-skill-load.config.json");
}

// A skill whose directory name is not the skill name, like a vendored copy.
function writeSkillDir(dirName: string, skillName: string): string {
  const dir = join(tmpCwd, "skills", dirName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${skillName}\ndescription: test skill\n---\n\nBody.\n`);
  return file;
}

function makeCtx(entries: unknown[] = [], opts: { hasUI?: boolean; cwd?: string } = {}) {
  return {
    hasUI: opts.hasUI ?? true,
    cwd: opts.cwd ?? tmpCwd,
    sessionManager: { getBranch: () => entries, getLeafId: () => `turn-${entries.length}`, getSessionId: () => "sess-12345678" },
  };
}

function bashEvent(command: string, id = "c1"): any {
  return { toolName: "bash", toolCallId: id, input: { command } };
}

function readEntry(path: string, callId = "r1"): unknown[] {
  return [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "read", arguments: { path } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: callId, content: [{ type: "text", text: "ok" }] } },
  ];
}

function failedReadEntry(path: string, callId = "r1"): unknown[] {
  return [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "read", arguments: { path } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: callId, isError: true, content: [{ type: "text", text: "ENOENT" }] } },
  ];
}

function skillTagEntry(skill: string): unknown[] {
  return [{ type: "message", message: { role: "user", content: [{ type: "text", text: `<skill name="${skill}" path="/x/SKILL.md">\nbody\n</skill>` }] } }];
}

async function fire(pi: MockExtensionAPI, event: any, ctx: any): Promise<any> {
  return pi.handlers["tool_call"][0](event, ctx);
}

function fireResult(pi: MockExtensionAPI, toolCallId: string, content: any[] = [{ type: "text", text: "done" }]): any {
  return pi.handlers["tool_result"][0]({ toolCallId, content }, undefined);
}

describe("pi-guard-git-skill-load", () => {
  let pi: MockExtensionAPI;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "gsk-test-home-"));
    tmpCwd = mkdtempSync(join(tmpdir(), "gsk-test-cwd-"));
    process.env.HOME = tmpHome;
    delete process.env.PI_GUARD_GIT_SKILL_LOAD_CONFIG;
    delete process.env.PI_GUARD_GIT_SKILL_LOAD;

    pi = new MockExtensionAPI();
    guard(pi as any);
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    if (savedConfig === undefined) delete process.env.PI_GUARD_GIT_SKILL_LOAD_CONFIG;
    else process.env.PI_GUARD_GIT_SKILL_LOAD_CONFIG = savedConfig;
    if (savedKill === undefined) delete process.env.PI_GUARD_GIT_SKILL_LOAD;
    else process.env.PI_GUARD_GIT_SKILL_LOAD = savedKill;
  });

  it("ignores non-bash tools — undefined return", async () => {
    const r = await fire(pi, { toolName: "read", input: { path: "x" } }, makeCtx());
    assert.equal(r, undefined);
  });

  it("ignores bash commands that write no prose — undefined return", async () => {
    for (const command of ["git status", "echo hi", "git log -1 --pretty=%B"]) {
      const r = await fire(pi, bashEvent(command), makeCtx());
      assert.equal(r, undefined);
    }
  });

  it("actionMatch names the reason for commit and gh prose commands", () => {
    assert.equal(actionMatch("git commit -m 'fix: x'"), "it writes a commit message");
    assert.equal(actionMatch("cd a && git commit -m x"), "it writes a commit message");
    assert.equal(actionMatch("gh pr create --title x"), "it writes pull-request text");
    assert.equal(actionMatch("gh pr comment 3 --body x"), "it writes pull-request text");
    assert.equal(actionMatch("gh issue comment 3 --body x"), "it writes issue text");
    assert.equal(actionMatch("git status"), "");
    assert.equal(actionMatch("gh pr merge 3"), "");
  });

  // v1.2.0: read-only commands mentioning prose words must not match —
  // the old regex blocked greps that merely quoted "gh pr edit" / "git commit".
  it("actionMatch ignores prose words used as data", () => {
    assert.equal(actionMatch("grep -rn 'gh pr edit' ~/.pi/agent/extensions/"), "");
    assert.equal(actionMatch("rg \"git commit --no-verify\" docs/ | head"), "");
    assert.equal(actionMatch("echo 'git commit is a command'"), "");
    assert.equal(actionMatch("cat <<'EOF'\ngit commit -m x\nEOF"), "");
    assert.equal(actionMatch("grep -E 'gh (pr|issue) (create|comment)' notes.md"), "");
  });

  it("actionMatch still matches real prose commands in compound and multi-line forms", () => {
    assert.equal(actionMatch("git -c user.name=bot commit -m x"), "it writes a commit message");
    assert.equal(
      actionMatch("git push -u origin HEAD\ngh pr create --base main --title t"),
      "it writes pull-request text",
    );
    assert.equal(actionMatch("if true; then gh pr review --approve 7; fi"), "it writes pull-request text");
    assert.equal(actionMatch("git add -A && git commit -m 'x' && git push"), "it writes a commit message");
  });

  it("blocks a commit when the skill was never loaded — { block: true }", async () => {
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx());
    assert.deepEqual(r, {
      block: true,
      reason:
        "Blocked: it writes a commit message before the asd-ste100 skill was loaded. " +
        "Run /skill:asd-ste100. Then repeat the same command.",
    });
  });

  it("blocks gh pr create when the skill was never loaded — { block: true }", async () => {
    const r = await fire(pi, bashEvent("gh pr create --title x --body y", "c1"), makeCtx());
    assert.equal(r.block, true);
    assert.match(r.reason, /pull-request text/);
  });

  it("reason names /skill: only when the path is unresolved", async () => {
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx());
    assert.ok(!r.reason.includes("Read /"));
    assert.match(r.reason, /Run \/skill:asd-ste100\./);
  });

  it("reason names the resolved SKILL.md path once found", async () => {
    const file = writeSkillDir("any-name", "asd-ste100");
    mkdirSync(join(tmpHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(tmpHome, ".pi", "agent", "settings.json"), JSON.stringify({ skills: [join(tmpCwd, "skills")] }));
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx());
    assert.equal(r.block, true);
    assert.match(r.reason, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("a successful read of the skill allows the call — undefined return", async () => {
    const file = writeSkillDir("any-name", "asd-ste100");
    const ctx = makeCtx([...readEntry(file), ...readEntry(join(tmpCwd, "other/SKILL.md"), "r2")]);
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), ctx);
    assert.equal(r, undefined);
  });

  it("a read under a directory named asd-ste100 allows the call", async () => {
    const file = join(tmpCwd, "skills", "asd-ste100", "SKILL.md");
    mkdirSync(join(tmpCwd, "skills", "asd-ste100"), { recursive: true });
    writeFileSync(file, "---\nname: asd-ste100\n---\n\nBody.\n");
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx(readEntry(file)));
    assert.equal(r, undefined);
  });

  it("a failed read does not count as a load — still blocked", async () => {
    const file = writeSkillDir("any-name", "asd-ste100");
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx(failedReadEntry(file)));
    assert.equal(r.block, true);
  });

  it("an expanded /skill command allows the call", async () => {
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx(skillTagEntry("asd-ste100")));
    assert.equal(r, undefined);
  });

  it("skillLoaded ignores the guard's own reason text", () => {
    const entries = [
      { type: "message", message: { role: "toolResult", toolCallId: "z", content: [{ type: "text", text: 'Run /skill:asd-ste100 and read <skill name="asd-ste100"' }] } },
    ];
    assert.equal(skillLoaded(entries, "asd-ste100", undefined), false);
  });

  it("blocks twice across turns, then allows with a reminder", async () => {
    const first = await fire(pi, bashEvent("git commit -m a", "c1"), makeCtx([], { cwd: tmpCwd }));
    assert.equal(first.block, true);
    const second = await fire(pi, bashEvent("git commit -m b", "c2"), makeCtx([{ type: "label" }], { cwd: tmpCwd }));
    assert.equal(second.block, true);
    const third = await fire(pi, bashEvent("git commit -m c", "c3"), makeCtx([{ type: "label" }, { type: "label" }], { cwd: tmpCwd }));
    assert.equal(third, undefined);
    const res = fireResult(pi, "c3");
    assert.equal(res.content.length, 2);
    assert.match(res.content[1].text, /^Reminder: the asd-ste100 skill is not loaded/);
    assert.equal(fireResult(pi, "c3"), undefined);
  });

  it("sibling calls in one turn count as one block", async () => {
    const ctx = makeCtx();
    const results = [];
    for (const id of ["a", "b", "c"]) results.push((await fire(pi, bashEvent(`git commit -m ${id}`, id), ctx)).block);
    assert.deepEqual(results, [true, true, true]);
    const next = await fire(pi, bashEvent("git commit -m d", "d"), makeCtx([{ type: "label" }]));
    assert.equal(next.block, true);
    const after = await fire(pi, bashEvent("git commit -m e", "e"), makeCtx([{ type: "label" }, { type: "label" }]));
    assert.equal(after, undefined);
  });

  it("session_start resets the block count", async () => {
    await fire(pi, bashEvent("git commit -m a", "c1"), makeCtx());
    await fire(pi, bashEvent("git commit -m b", "c2"), makeCtx([{ type: "label" }]));
    pi.handlers["session_start"][0]({}, undefined);
    const r = await fire(pi, bashEvent("git commit -m c", "c3"), makeCtx());
    assert.equal(r.block, true);
  });

  it("maxBlocks 0 means remind, never block", async () => {
    writeFileSync(userConfigPath(), JSON.stringify({ maxBlocks: 0 }));
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx());
    assert.equal(r, undefined);
    const res = fireResult(pi, "c1");
    assert.match(res.content[1].text, /^Reminder:/);
  });

  it("loadGuardConfig falls back to asd-ste100 with no file", () => {
    assert.deepEqual(loadGuardConfig(tmpCwd), { skill: "asd-ste100", maxBlocks: 2 });
  });

  it("invalid config JSON falls back to the defaults", () => {
    writeFileSync(userConfigPath(), "{ not json");
    assert.deepEqual(loadGuardConfig(tmpCwd), { skill: "asd-ste100", maxBlocks: 2 });
  });

  it("skill and maxBlocks load from the user config", () => {
    writeFileSync(userConfigPath(), JSON.stringify({ skill: "other-skill", maxBlocks: 5 }));
    assert.deepEqual(loadGuardConfig(tmpCwd), { skill: "other-skill", maxBlocks: 5 });
  });

  it("project config wins over the user config", () => {
    writeFileSync(userConfigPath(), JSON.stringify({ skill: "user-skill" }));
    writeFileSync(projectConfigPath(), JSON.stringify({ skill: "project-skill" }));
    assert.deepEqual(loadGuardConfig(tmpCwd), { skill: "project-skill", maxBlocks: 2 });
  });

  it("PI_GUARD_GIT_SKILL_LOAD_CONFIG wins over both files", () => {
    writeFileSync(userConfigPath(), JSON.stringify({ skill: "user-skill" }));
    writeFileSync(projectConfigPath(), JSON.stringify({ skill: "project-skill" }));
    const envFile = join(tmpHome, "env-config.json");
    writeFileSync(envFile, JSON.stringify({ skill: "env-skill", maxBlocks: 9 }));
    process.env.PI_GUARD_GIT_SKILL_LOAD_CONFIG = envFile;
    assert.deepEqual(loadGuardConfig(tmpCwd), { skill: "env-skill", maxBlocks: 9 });
  });

  it("a negative maxBlocks falls back to the default", () => {
    writeFileSync(userConfigPath(), JSON.stringify({ maxBlocks: -3 }));
    assert.deepEqual(loadGuardConfig(tmpCwd), { skill: "asd-ste100", maxBlocks: 2 });
  });

  it("resolveSkillPath finds a skill through settings roots", () => {
    const file = writeSkillDir("vendored-copy", "asd-ste100");
    mkdirSync(join(tmpHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(tmpHome, ".pi", "agent", "settings.json"), JSON.stringify({ skills: [join(tmpCwd, "skills")] }));
    assert.equal(resolveSkillPath("asd-ste100", tmpCwd), file);
  });

  it("resolveSkillPath expands a ~ entry in settings skills", () => {
    const skills = join(tmpHome, ".pi", "agent", "skills");
    const dir = join(skills, "asd-ste100");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, "---\nname: asd-ste100\n---\n\nBody.\n");
    mkdirSync(join(tmpHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(tmpHome, ".pi", "agent", "settings.json"), JSON.stringify({ skills: ["~/.pi/agent/skills"] }));
    assert.equal(resolveSkillPath("asd-ste100", tmpCwd), file);
  });

  it("resolveSkillPath returns empty for an unknown skill", () => {
    assert.equal(resolveSkillPath("no-such-skill", tmpCwd), "");
  });

  it("decide returns allow when loaded", () => {
    assert.deepEqual(decide({ why: "it writes a commit message", loaded: true, blocksSoFar: 0, maxBlocks: 2, skill: "asd-ste100", skillPath: "" }), { action: "allow" });
  });

  it("decide switches to remind at maxBlocks", () => {
    const d = decide({ why: "it writes issue text", loaded: false, blocksSoFar: 2, maxBlocks: 2, skill: "asd-ste100", skillPath: "/x/SKILL.md" });
    assert.equal(d.action, "remind");
    assert.match(d.text, /^Reminder:/);
  });

  it("a block appends one log line for the gated call", async () => {
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx());
    assert.equal(r.block, true);
    const log = readFileSync(join(tmpHome, ".pi", "agent", "tmp", "pi-guard-git-skill-load.log"), "utf8");
    assert.equal(log.split("\n").filter((l) => l !== "").length, 1);
    assert.match(log, /action=block turns=1 session=sess-123/);
    assert.match(log, /git commit -m x/);
  });

  it("an allow appends a line too, so a quiet session is provable", async () => {
    const file = writeSkillDir("any-name", "asd-ste100");
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx(readEntry(file)));
    assert.equal(r, undefined);
    const log = readFileSync(join(tmpHome, ".pi", "agent", "tmp", "pi-guard-git-skill-load.log"), "utf8");
    assert.match(log, /action=allow/);
  });

  it("a remind appends a line with action=remind", async () => {
    writeFileSync(userConfigPath(), JSON.stringify({ maxBlocks: 0 }));
    const r = await fire(pi, bashEvent("gh pr comment 3 --body x", "c1"), makeCtx());
    assert.equal(r, undefined);
    const log = readFileSync(join(tmpHome, ".pi", "agent", "tmp", "pi-guard-git-skill-load.log"), "utf8");
    assert.match(log, /action=remind turns=0/);
    assert.match(log, /gh pr comment 3/);
  });

  it("logDecision returns false when the log path is not a directory", () => {
    userConfigPath();
    writeFileSync(join(tmpHome, ".pi", "agent", "tmp"), "not a directory");
    assert.equal(logDecision("skill=x action=allow"), false);
  });

  it("a failed log write still blocks the call", async () => {
    userConfigPath();
    writeFileSync(join(tmpHome, ".pi", "agent", "tmp"), "not a directory");
    const r = await fire(pi, bashEvent("git commit -m x", "c1"), makeCtx());
    assert.equal(r.block, true);
  });

  it("PI_GUARD_GIT_SKILL_LOAD=0 registers no handlers", () => {
    process.env.PI_GUARD_GIT_SKILL_LOAD = "0";
    const quiet = new MockExtensionAPI();
    guard(quiet as any);
    assert.equal(Object.keys(quiet.handlers).length, 0);
  });
});
