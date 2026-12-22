# mumpo

Personal skills and agents, packaged as one Claude Code plugin. It is a skills-dir plugin: any folder under `~/.claude/skills/` with a `.claude-plugin/plugin.json` loads automatically as `<name>@skills-dir`, with no marketplace or install step. `~/.claude` comes from the dotfiles' `claude/` stow package, so edits here are live in the next session (or after `/reload-plugins`).

## Why a plugin

`claude plugin eval` is the only way to run these evals, and it needs a plugin:

- An eval run only sees the agents bundled in the plugin under test. Agents in `~/.claude/agents/` are not loaded, so a skill that spawns one of them cannot be evaluated.
- skill-creator's own runner executes each test inside a subagent, which cannot spawn the subagents these skills rely on.

Everything in a plugin is namespaced: the skill `trim-comments` loads as `mumpo:trim-comments` and the agent `comment-grumpy` as `mumpo:comment-grumpy`. Skills must spawn agents by the full name (`subagent_type: "mumpo:comment-grumpy"`).

## Layout

```
.claude-plugin/plugin.json   # name only; skills/ and agents/ are found by convention
skills/<skill>/SKILL.md
agents/<agent>.md
bin/git                      # git wrapper for eval runs, see "git inside eval runs"
evals/
├── stage-fixture.sh         # shared setup: git repo with the case's files/ staged as new
├── results/                 # run output (reports, JSON), gitignored
└── <skill>/<case>/
    ├── prompt.md
    ├── case.yaml
    ├── stage-fixture.sh     # two-line wrapper around ../../stage-fixture.sh
    ├── files/               # the fixture, usually one file with one comment under test
    └── graders/NN-*.md
```

## Adding a skill

Create `skills/<skill>/SKILL.md` and, if it needs one, `agents/<agent>.md`. Nothing to register: the manifest does not list components. Check it loads with `claude plugin details mumpo@skills-dir`.

## Adding an eval case

Copy an existing case folder under `evals/<skill>/` and change:

- `files/`: the fixture. The setup script stages it as a new file in a fresh repo, so the whole file shows in `git diff HEAD`.
- `prompt.md`: a settings block, then the prompt as the user would type it. Keep it a plain request rather than a slash command, so the no-plugin baseline arm gets a fair attempt. `allowed_tools` must include `Agent` if the skill spawns a subagent.
- `case.yaml`: `name` matches the folder, `expected_outcome` describes success, `context.scaffold_script: stage-fixture.sh`.
- `graders/`: one statement per file.
  - `type: llm` with `focus: trace` lets the judge see tool calls, not just the final message.
  - `type: tool_used` checks a tool call deterministically. The subagent tool is named `Agent` in calls, even though the session's tool list says `Task`. Use `input_match` (a regex) for the agent name.
  - `arm: with-only` for anything only the skill can do (spawning its agent, the agent's verdict). These show as plugin-fired indicators and do not count toward the score, so the baseline is not penalised for lacking them.

The case wrapper must be a real script, not a symlink: the harness resolves symlinks before running, so `$0` would point at `evals/` and the shared script would not find the case's `files/`.

Cases where plain Claude already gets it right score the same in both arms. Prefer cases that tell the arms apart: comments that should be kept (a *why*, a doc comment on a public API, a lint directive) catch an over-eager skill, and borderline ones show what the agent's rules add.

## Running

From this folder:

```sh
claude plugin eval . --scaffold --allow-tools Write,Edit,Bash,Agent --no-publish --trust-plugin
```

- `--no-publish`: without it the HTML report is uploaded to claude.ai.
- `--runs 1` for a smoke test; the default is 3 runs per arm, plus a no-plugin baseline arm.
- `--eval-dir evals/<skill>` to run one skill's cases (results then go to `evals/<skill>/results/`). `--case '<glob>'` matches case names, which do not include the skill, so it only picks individual cases.
- The run exits 1 when any case scores below `--threshold` (default 1.0), so a zero exit means every scored grader passed.
- `--json evals/results/<name>.json` for results you can query with `jq`: `.cases[].arms.with[].graders[]` holds each verdict, `.costUsd` the cost.
- `--keep-temp` keeps each run's folder. The transcript is at `<tracePath>` (`/private/tmp/e-*/out/trace.jsonl`) and the generated sandbox rules at `/private/tmp/e-*/config/settings.json`. The folders are read-only, so remove them with `chmod -R u+rwx` then `rm -rf`.

A single-case run costs about $0.17 for both arms at `--runs 1`.

## git inside eval runs

On macOS, git does not run by name inside `claude plugin eval` ([anthropics/claude-code#108887](https://github.com/anthropics/claude-code/issues/108887), open as of 2.1.332). The sandbox denies reading the real git binaries, because git's credential helpers are symlinks to them. So `PATH` lookup falls through to Apple's `/usr/bin/git` stub, which exits 72 with an `xcrun_db` error. A skill then usually falls back to reading files itself and skips its agent, which makes results meaningless.

The workaround here:

- `bin/git` is a wrapper script (not a symlink, which lookup would skip) that runs Homebrew's git (`brew "git"` in the dotfiles `Brewfile`).
- The dotfiles' `claude/.claude/settings.json` puts this `bin/` first in `env.PATH`. That setting overrides the shell's `PATH` for every Claude session, eval runs included, and it is the only `PATH` a run sees. Runs get a temporary `HOME`, so shell rc files are never read.

Constraints found while setting it up:

- The `PATH` entry must be the real path inside the dotfiles, not a path through a stowed link. Runs deny reading `$HOME` and only allow the resolved `PATH` folders.
- Nothing a run needs at runtime may live under `evals/`. Runs deny reading the plugin's `evals/` folder, so the model cannot read its graders, and that deny beats the `PATH` allow.

To see a run's sandbox rules without paying for a model call, point it at a dead endpoint. The settings are written as soon as the run starts. The run then keeps retrying the endpoint and never exits, so stop it with Ctrl-C (there is no `timeout` on this machine), then read the kept settings and remove the folder:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:9 ANTHROPIC_API_KEY=dummy \
  claude plugin eval . --ablation none --runs 1 --allow-tools Bash --keep-temp --no-publish --trust-plugin --max-cost-usd 0.01
jq '.sandbox.filesystem' /private/tmp/e-*/config/settings.json
```

Once #108887 is fixed, `bin/git`, the `env.PATH` entry and possibly `brew "git"` can go.
