[![ci](https://github.com/sam-albon-li/pi-guard-git-skill-load/actions/workflows/ci.yml/badge.svg)](https://github.com/sam-albon-li/pi-guard-git-skill-load/actions/workflows/ci.yml)

# pi-guard-git-skill-load

Blocks `git commit` and `gh` prose commands until the configured skill has been loaded in the session. The default skill is `asd-ste100`; both the skill and the block count are configurable.

## Install

`pi install git:github.com/sam-albon-li/pi-guard-git-skill-load@v1.0.0`

Unpinned form:
`pi install git:github.com/sam-albon-li/pi-guard-git-skill-load`

Note: use `pi remove git:github.com/sam-albon-li/pi-guard-git-skill-load` to uninstall.

## How it works

Gated calls are bash commands that write prose an agent will read: `git commit`, `gh pr create`, `gh pr comment`, `gh pr review`, `gh pr edit`, `gh issue create`, `gh issue comment`. They match inside compound commands too.

When the configured skill is not loaded, the call is blocked. The reason names the resolved `SKILL.md` path, or `/skill:<name>` when the path cannot be resolved, and says to repeat the same command after loading. The model loads the skill, retries, and the call runs.

Load evidence comes from the session transcript, so it survives `/resume`, `/reload` and compaction. Evidence is an expanded `/skill:` message, or a `read` of the skill `SKILL.md` that did not error. A skill directory may be named differently from the skill, so the `SKILL.md` frontmatter `name` is checked as well.

Blocking is capped at `maxBlocks` blocked turns per session. After that the call runs and a one-line reminder is appended to the tool result, so the guard stops nagging without silently relaxing forever. Sibling tool calls in one assistant turn count as one block. `session_start` resets the count.

Headless sessions are blocked the same way as TUI sessions: there is no dialog, the reason goes to the model. Set `PI_GUARD_GIT_SKILL_LOAD=0` to disable the extension; it registers no handlers.

## Configuration

Optional JSON config, searched in this order:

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

* `skill`: skill name to require before prose writes
* `maxBlocks`: blocked turns before the guard only reminds; `0` means never block
* a missing or invalid file falls back to `asd-ste100` and `2`

The reason text names the skill `SKILL.md` path when it can be found. Resolution scans the `skills` roots in `~/.pi/agent/settings.json` and `$CWD/.pi/settings.json`, then `~/.agents/skills`, `~/.pi/agent/skills`, `~/.pi/agent/git`, `~/.pi/agent/npm`, `.agents/skills` and `.pi/skills`, for a `SKILL.md` whose frontmatter `name` matches.

## Development

`npm test` (zero dependencies, Node ≥ 22.19 runs TypeScript natively)

`npm run test:e2e` (drives real headless pi sessions against a scratch repo; needs a working default model. Set `E2E_MODEL='provider/model'` when the session default is not the one the local server is serving)
