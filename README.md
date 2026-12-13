[![ci](https://github.com/sam-albon-li/pi-guard-git-skill-load/actions/workflows/ci.yml/badge.svg)](https://github.com/sam-albon-li/pi-guard-git-skill-load/actions/workflows/ci.yml)

# pi-guard-git-skill-load

This pi extension blocks bash commands that write prose an agent will read. It blocks them until the session loads a skill you configure. The default skill is `asd-ste100`. You can change both the skill name and the block count.

## Install

`pi install git:github.com/sam-albon-li/pi-guard-git-skill-load@v1.1.0`

Unpinned form:
`pi install git:github.com/sam-albon-li/pi-guard-git-skill-load`

Note: use `pi remove git:github.com/sam-albon-li/pi-guard-git-skill-load` to uninstall.

## How it works

The guard watches these bash commands:

* `git commit`
* `gh pr create`, `gh pr comment`, `gh pr review`, `gh pr edit`
* `gh issue create`, `gh issue comment`

The guard also gates a compound command like `cd app && git commit -m x`.

When the session did not load the skill, the guard blocks the call. The block reason names the resolved `SKILL.md` path, or `/skill:<name>` when the guard cannot resolve that path. The reason also tells the model to repeat the same command. The model loads the skill, repeats the command, and the call runs.

The guard reads load evidence from the session transcript. That evidence survives `/resume`, `/reload` and compaction. Evidence is one of these:

* an expanded `/skill:` message
* a `read` of the skill `SKILL.md` that returned no error

A skill directory can carry a name that differs from the skill name. The guard then reads the `SKILL.md` frontmatter `name` and matches that instead.

The guard blocks at most `maxBlocks` turns per session. After that cap the call runs, and the guard appends a one-line reminder to the tool result. Sibling tool calls in one assistant turn count as one block. `session_start` resets the count.

Headless sessions behave like TUI sessions. There is no dialog, and the reason goes to the model. Set `PI_GUARD_GIT_SKILL_LOAD=0` to disable the extension. A disabled extension registers no handlers.

Every gated call writes one line to `~/.pi/agent/tmp/pi-guard-git-skill-load.log`. The line names the skill, the action, the block count, the session id and the command. Grep that file to see whether the guard ran. A failed log write never changes the decision.

## Configuration

The guard reads an optional JSON file. Search order:

1. `PI_GUARD_GIT_SKILL_LOAD_CONFIG` environment variable
2. `$CWD/.pi/pi-guard-git-skill-load.config.json`
3. `~/.pi/agent/pi-guard-git-skill-load.config.json`

Format (see `pi-guard-git-skill-load.example.json`):

```json
{
  "skill": "asd-ste100",
  "maxBlocks": 2
}
```

* `skill`: skill name the guard requires before prose writes
* `maxBlocks`: blocked turns before the guard only reminds, so `0` never blocks
* a missing or invalid file falls back to `asd-ste100` and `2`

The reason text names the `SKILL.md` path only when the guard can resolve it. The guard resolves the path by scanning these roots for a `SKILL.md` whose frontmatter `name` matches:

1. the `skills` roots in `~/.pi/agent/settings.json` and in `$CWD/.pi/settings.json`
2. `.agents/skills` and `.pi/skills` under the session cwd
3. `~/.agents/skills` and `~/.pi/agent/skills`
4. `~/.pi/agent/git` and `~/.pi/agent/npm`

## Development

`npm test` (zero dependencies, Node ≥ 22.19 runs TypeScript natively)

`npm run test:e2e` (drives real headless pi sessions against a scratch repo, so it needs a working model. CI does not run this suite. Set `E2E_MODEL='provider/model'` when the session default model is not the model the local server serves)

## Dependency (v1.3.0+)

The command-position scanner lives in `sam-albon-li/pi-cmdpos`. Pi does not
install package dependencies, so clone it once where pi resolves it:

```
git clone git@github.com:sam-albon-li/pi-cmdpos.git ~/.pi/agent/node_modules/pi-cmdpos
```
