// Pi extension: block prose writes until a configured skill is loaded.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { findCommands, maskData } from "pi-cmdpos";

export const DEFAULT_SKILL = "asd-ste100";
export const DEFAULT_MAX_BLOCKS = 2;
const CONFIG_KEY = "pi-guard-git-skill-load.config.json";
const SETTINGS_NAME = "settings.json";
const SKILL_FILE = "SKILL.md";
const LOG_NAME = "pi-guard-git-skill-load.log";
const MAX_LOG_LINES = 2000;
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_DIRS = 400;

// git/gh global flags whose next token is a value, not a subcommand.
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--exec-path"]);
const GH_VALUE_FLAGS = new Set(["-R", "--repo"]);

function nextToken(tokens: string[], i: number): { token: string; next: number } {
  const t = tokens[i];
  if (t.startsWith("-") && !t.includes("=") && (GIT_VALUE_FLAGS.has(t) || GH_VALUE_FLAGS.has(t))) {
    return { token: tokens[i + 1] ?? "", next: i + 2 };
  }
  return { token: t, next: i + 1 };
}

// Subcommand after git global options: `git -c a=b commit` still commits.
function gitSubcommand(rest: string): string {
  const tokens = rest.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t.startsWith("-")) return t;
    if (t === "-") return "";
    i = nextToken(tokens, i).next;
  }
  return "";
}

// gh subcommand + action after global options.
function ghSubactions(rest: string): [string, string] {
  const tokens = rest.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith("-") && !tokens[i].includes("=")) i = nextToken(tokens, i).next;
  return [tokens[i] ?? "", tokens[i + 1] ?? ""];
}

// Says why a bash command writes prose an agent will read, else empty.
// Command-position aware (v1.2.0): a bare regex matched the words `gh pr
// edit` inside grep patterns and echo strings and blocked read-only calls.
// The scanner itself lives in the pi-cmdpos package (v1.3.0); pi installs no
// dependencies, so it resolves from ~/.pi/agent/node_modules/pi-cmdpos — see
// that README for the one-time clone.
// False negatives (prose hidden in an
// `eval`-style string) stay possible; this guard is a nudge, not a wall.
export function actionMatch(command: string): string {
  const masked = maskData(command);
  for (const occ of findCommands(masked, "git")) {
    if (gitSubcommand(occ.rest) === "commit") return "it writes a commit message";
  }
  for (const occ of findCommands(masked, "gh")) {
    const [sub, action] = ghSubactions(occ.rest);
    if (sub === "pr" && ["create", "comment", "review", "edit"].includes(action)) return "it writes pull-request text";
    if (sub === "issue" && ["create", "comment"].includes(action)) return "it writes issue text";
  }
  return "";
}

// True when a read path names this skill, by directory or by frontmatter.
export function skillFileMatches(path: string, skill: string, resolved: string | undefined): boolean {
  if (!/[sS][kK][iI][lL][lL]\.md$/.test(path)) return false;
  if (resolved && path === resolved) return true;
  if (path.endsWith(`/${skill}/SKILL.md`)) return true;
  return frontmatterName(path) === skill;
}

// Name from a SKILL.md frontmatter block, else empty.
export function frontmatterName(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8").slice(0, 1024);
  } catch {
    return "";
  }
  if (!text.startsWith("---")) return "";
  const end = text.indexOf("\n---", 3);
  const block = end === -1 ? text : text.slice(0, end);
  for (const line of block.split("\n")) {
    const m = /^\s*name\s*:\s*(.+?)\s*$/.exec(line);
    if (m) return m[1].replace(/^["']|["']$/g, "");
  }
  return "";
}

function entryType(entry: unknown): string {
  return entry && typeof entry === "object" ? String((entry as { type?: unknown }).type ?? "") : "";
}

// Session entries carry their message one level down.
function messageOf(entry: unknown): unknown {
  return entryType(entry) === "message" ? (entry as { message?: unknown }).message : undefined;
}

function textsOf(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && typeof part.text === "string") out.push(part.text);
  }
  return out;
}

function roleOfMessage(msg: unknown): string {
  return msg && typeof msg === "object" ? String((msg as { role?: unknown }).role ?? "") : "";
}

function readCallsOf(msg: unknown): Array<{ id: string; path: string }> {
  const content = msg && typeof msg === "object" ? (msg as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return [];
  const out: Array<{ id: string; path: string }> = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type !== "toolCall" || part.name !== "read") continue;
    const args = part.arguments;
    const path = args && typeof args === "object" ? String(args.path ?? "") : "";
    out.push({ id: String(part.id ?? ""), path });
  }
  return out;
}

// True when the skill is in context, expanded by command or read without error.
export function skillLoaded(entries: unknown[], skill: string, resolved: string | undefined): boolean {
  const tag = `<skill name="${skill}"`;
  const reads: string[] = [];
  const okReads = new Set<string>();
  for (const entry of entries) {
    if (entryType(entry) === "custom_message" && textsOf((entry as { content?: unknown }).content).some((t) => t.includes(tag))) return true;
    const msg = messageOf(entry);
    if (!msg) continue;
    const role = roleOfMessage(msg);
    if (role === "toolResult" && (msg as { isError?: boolean }).isError !== true) {
      okReads.add(String((msg as { toolCallId?: unknown }).toolCallId ?? ""));
    }
    if (role === "user" || role === "custom") {
      if (textsOf((msg as { content?: unknown }).content).some((t) => t.includes(tag))) return true;
    }
    if (role === "assistant") {
      for (const call of readCallsOf(msg)) {
        if (call.path && skillFileMatches(call.path, skill, resolved)) reads.push(call.id);
      }
    }
  }
  return reads.some((id) => okReads.has(id));
}

// Config search: env var, then project file, then user file, then defaults.
export function loadGuardConfig(cwd: string): { skill: string; maxBlocks: number } {
  const fallback = { skill: DEFAULT_SKILL, maxBlocks: DEFAULT_MAX_BLOCKS };
  let file: string | null = null;
  if (process.env.PI_GUARD_GIT_SKILL_LOAD_CONFIG) {
    file = process.env.PI_GUARD_GIT_SKILL_LOAD_CONFIG;
  } else {
    const projectFile = join(cwd, ".pi", CONFIG_KEY);
    file = existsSync(projectFile) ? projectFile : join(homedir(), ".pi", "agent", CONFIG_KEY);
  }
  if (!file || !existsSync(file)) return fallback;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fallback;

  const cfg = parsed as { skill?: unknown; maxBlocks?: unknown };
  const skill = typeof cfg.skill === "string" && cfg.skill.trim() !== "" ? cfg.skill.trim() : DEFAULT_SKILL;
  const maxBlocks = typeof cfg.maxBlocks === "number" && cfg.maxBlocks >= 0 ? Math.trunc(cfg.maxBlocks) : DEFAULT_MAX_BLOCKS;
  return { skill, maxBlocks };
}

// Skill roots the session would load from: settings lists, then known places.
function skillRoots(cwd: string): string[] {
  const agentDir = join(homedir(), ".pi", "agent");
  const projectPi = join(cwd, ".pi");
  const roots: string[] = [];
  for (const dir of [projectPi, agentDir]) {
    const file = join(dir, SETTINGS_NAME);
    if (!existsSync(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const skills = parsed && typeof parsed === "object" ? (parsed as { skills?: unknown }).skills : undefined;
    if (!Array.isArray(skills)) continue;
    for (const entry of skills) {
      if (typeof entry !== "string" || entry.trim() === "") continue;
      const raw = entry.trim();
      if (raw === "~") roots.push(homedir());
      else if (raw.startsWith("~/")) roots.push(join(homedir(), raw.slice(2)));
      else roots.push(isAbsolute(raw) ? raw : join(dir, raw));
    }
  }
  roots.push(join(cwd, ".agents", "skills"), join(projectPi, "skills"));
  roots.push(join(homedir(), ".agents", "skills"), join(agentDir, "skills"));
  roots.push(join(agentDir, "git"), join(agentDir, "npm"));
  return roots;
}

// First SKILL.md under dir that names this skill, else empty.
function findSkillFile(dir: string, skill: string, depth: number, budget: { dirs: number }): string {
  if (depth > MAX_SCAN_DEPTH || budget.dirs > MAX_SCAN_DIRS) return "";
  budget.dirs += 1;
  const here = join(dir, SKILL_FILE);
  if (existsSync(here)) {
    const base = dir.slice(dir.lastIndexOf("/") + 1);
    return base === skill || frontmatterName(here) === skill ? here : "";
  }
  let entries: unknown;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const dirent = entry as { name?: string; isDirectory?: () => boolean; isSymbolicLink?: () => boolean };
    if (!dirent.name || !dirent.isDirectory() || dirent.isSymbolicLink()) continue;
    const found = findSkillFile(join(dir, dirent.name), skill, depth + 1, budget);
    if (found) return found;
  }
  return "";
}

// Log path read per write, so tests can move HOME.
function logPath(): string {
  return join(homedir(), ".pi", "agent", "tmp", LOG_NAME);
}

// Records one gated decision; a failed write never breaks the guard.
export function logDecision(line: string): boolean {
  const file = logPath();
  try {
    const dir = dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    const lines = readFileSync(file, "utf8").split("\n");
    if (lines.length > MAX_LOG_LINES) writeFileSync(file, lines.slice(-MAX_LOG_LINES).join("\n"));
    return true;
  } catch {
    return false;
  }
}

// Absolute SKILL.md path for a skill name, or empty when not found.
export function resolveSkillPath(skill: string, cwd: string): string {
  const budget = { dirs: 0 };
  for (const root of skillRoots(cwd)) {
    const found = findSkillFile(root, skill, 0, budget);
    if (found) return found;
  }
  return "";
}

export type Decision = { action: "allow" } | { action: "block"; reason: string } | { action: "remind"; text: string };

// Blocks until the skill loads, at most maxBlocks times, then reminds.
export function decide(o: { why: string; loaded: boolean; blocksSoFar: number; maxBlocks: number; skill: string; skillPath: string }): Decision {
  if (o.loaded) return { action: "allow" };
  const where = o.skillPath ? `Read ${o.skillPath}, or run /skill:${o.skill}.` : `Run /skill:${o.skill}.`;
  const reason = `Blocked: ${o.why} before the ${o.skill} skill was loaded. ${where} Then repeat the same command.`;
  const reminder = `Reminder: the ${o.skill} skill is not loaded in this session. Load it before more prose writes.`;
  if (o.blocksSoFar < o.maxBlocks) return { action: "block", reason };
  return { action: "remind", text: reminder };
}

export default function (pi: ExtensionAPI) {
  if (process.env.PI_GUARD_GIT_SKILL_LOAD === "0") return;

  let blocks = 0;
  let lastTurn: string | null | undefined;
  const reminders = new Map<string, string>();
  const pathCache = new Map<string, string>();

  pi.on("session_start", () => {
    blocks = 0;
    lastTurn = undefined;
    reminders.clear();
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash") return;
    const command = event.input && typeof event.input === "object" ? String((event.input as { command?: unknown }).command ?? "") : "";
    const why = actionMatch(command);
    if (!why) return;

    const cfg = loadGuardConfig(ctx.cwd);
    const cacheKey = `${cfg.skill}\u0000${ctx.cwd}`;
    if (!pathCache.has(cacheKey)) pathCache.set(cacheKey, resolveSkillPath(cfg.skill, ctx.cwd));
    const skillPath = pathCache.get(cacheKey) ?? "";
    const loaded = skillLoaded(ctx.sessionManager.getBranch(), cfg.skill, skillPath || undefined);
    const d = decide({ why, loaded, blocksSoFar: blocks, maxBlocks: cfg.maxBlocks, skill: cfg.skill, skillPath });
    const sessionId = String(ctx.sessionManager.getSessionId() ?? "").slice(0, 8);
    if (d.action === "block") {
      // Sibling calls share one assistant turn, so they share one block.
      const turn = ctx.sessionManager.getLeafId();
      if (turn !== lastTurn) blocks += 1;
      lastTurn = turn;
      logDecision(`skill=${cfg.skill} action=block turns=${blocks} session=${sessionId} :: ${command.slice(0, 160)}`);
      return { block: true, reason: d.reason };
    }
    logDecision(`skill=${cfg.skill} action=${d.action} turns=${blocks} session=${sessionId} :: ${command.slice(0, 160)}`);
    if (d.action === "remind") reminders.set(event.toolCallId, d.text);
  });

  pi.on("tool_result", (event) => {
    const text = reminders.get(event.toolCallId);
    if (!text) return;
    reminders.delete(event.toolCallId);
    return { content: [...event.content, { type: "text" as const, text }] };
  });
}
