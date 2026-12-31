# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

This is a Claude Code plugin marketplace package (`agent-tools`) by Rob Madole. It provides AI agent tools for testing and quality assurance.

## Architecture

- **`.claude-plugin/marketplace.json`** — Top-level marketplace manifest. Declares the package name, owner, and lists all plugins.
- **`plugins/<name>/`** — Each plugin. Its config lives at `plugins/<name>/.claude-plugin/plugin.json` and its skills under `plugins/<name>/skills/<skill>/`.

The manifest schema follows `https://anthropic.com/claude-code/marketplace.schema.json`.

## Plugins & Skills

- **`testing`** — Testing tools for developing software.
  - `browser-test` — Orchestrate QA browser testing via Gherkin specs and Playwright. With `"runner": "jev"`, `scripts/jev-run.js` runs specs first with TypeSafe's Jev model and only its leftovers go to Claude subagents. Opt-in foci (`foci/*.md`, asked before every run): accessibility replays all scenarios on Claude (vendored axe-core); responsive (`pass: responsive`) plays every scenario again at 320/375/768px, Jev first, measuring each state (`scripts/responsive.js`) and recording each width when video is on; the functional run is the 1280px width and measures its own states (`--measure`) instead of a fourth replay. `report.js` records their findings and flags flaky scenarios. With `"video"` in reports, both runners record each scenario through `scripts/human.js` (pointer, typing, click ripple) and `scripts/video-cut.js` cuts it to its steps for the HTML report. `report.js build` writes the report to `{run dir}/report.html`, linking `video/*.mp4` and `frames/*.png` beside it (nothing embedded, nothing in git). `scripts/doctor.js` checks the machine at Prerequisites: it stops only for what a run can't do without, falls back to the Claude runner when Jev can't run, and its hints close the run under **For next time**.
  - `bug-hunter` — Time/count-boxed bug hunt against a feature branch, combining code reading with live browser verification, ending in a scored report.
  - `jit-catch` — Generate catching tests for Elixir code changes to check a diff for bugs.
  - Mod (`hooks/register.tsx`): live status of the newest browser-test run, read only from `{directory}/tmp/run-N/run.db` (no tool-call watching). A band above the prompt and a toast per new failure. Phases come from `report.js phase`, which `SKILL.md` calls at each phase boundary. The query and verdict logic are in `hooks/status.ts`. It runs the query through `bun -e` with Bun's built-in SQLite, so it needs nothing the skill doesn't.
- **`develop`** — Tools for writing code during development.
  - `hobgoblin` — Examine similar files for consistency violations and produce a list of differences.
- **`quality`** — Tools for reviewing code quality.
  - `deskcheck` — Local, interactive PR review: splits a branch diff into sections and serves a web UI with resumable per-section "reviewed" state. A "New since review" view groups files changed after their review finished by the commit that last changed them (`since_review()` in `server.py`, `review_points` table). `:` opens a "Message Claude" dialog: `send_message()` prints one `REVIEWER_MESSAGE: {json}` line for the Monitor and stores nothing.
  - Mod (`hooks/register.tsx`): under the prompt, shows the running deskcheck review's URL as a link and its hunks-reviewed count, polled from `server.py`'s `/api/progress`. Picks the URL up from the `Serving on` line in tool output; hides when the server stops answering.
- **`humanity`** — Agent to human interaction, or dealing with the wetware simians who walk on two legs.
  - `whoa-hang-on` — Stop and re-align a human who has lost the thread: backtrack from the last message and explain in a ladder of short, self-contained rungs, one per message, checking understanding at each rung before continuing.
  - `one-at-a-time` — The human says a list of questions, notes, or decisions is too much. Break it into single items, rewrite each to stand alone (no cross-references, no thread shorthand), and hand them over one per message, waiting for an answer before the next.
  - `explain-it` — `/explain-it setup|new <name>|view [name]`: set a repo up for animated explainers, start one (asks what it explains, then writes an outline for the human to approve), or open one in the browser. A thin wrapper over the `@explain-it/core` CLI run through `npx`; the authoring rules come from `npx @explain-it/core guide`, not this skill.
  - `bridge` — Captain (the operator), first officer (session in the main checkout on the default branch, named `session:` from `.bridge.md` or `<repo>-bridge`), visiting officer (a second session there, on one mission), away teams (sessions in linked worktrees). `/bridge` writes a minimal `.bridge.md`; the project's own rules grow in its prose.
  - Mod (`hooks/register.tsx`): does nothing without `.bridge.md`. Decides the role from git at `session.start` and adds a Bridge section to the system prompt (`prompt.compose`). On the bridge: registers the `board` tool (`mcp__humanity__board`: add/update/done/list/mission), opens the board pane (details/compact, click to select, explain/status buttons) and draws the band. A selected item rides along with the next prompt as `context` (`prompt.submit`). The board lives at `<git common dir>/bridge/board.json`; its logic is pure in `hooks/board.ts`, the `.bridge.md` frontmatter reader (flat keys only) in `hooks/config.ts`. Tests: `claude plugin test plugins/humanity`.

## Design System

The tools with a web UI (deskcheck's review page, browser-test's report) share one design system, drawn in the Paper file "Agent tools design system" (tokens in its Theme tab, `--at-*` light and `--at-dark-*` dark; components on a page per tool). The code side lives in `design/`:

- **`tokens.paper.css`** — Paper's token export (`get_tokens`, format css). After changing tokens in Paper, export again over this file; never edit it by hand.
- **`agent-tools.css`** — the shared stylesheet. Its block between `tokens:start` and `tokens:end` is built from `tokens.paper.css` by `scripts/design-sync.py` (the `--at-dark-*` set becomes the `--at-*` names under `data-theme="dark"` and `prefers-color-scheme: dark`); the rest is hand-written and uses only `--at-*` tokens. Values Paper can't hold as tokens (shadows, e.g. `--at-shadow-card`) are defined there by hand, light and dark.

Both tools draw only from these tokens: no colors of their own. deskcheck links `/assets/agent-tools.css` (served by `server.py`); browser-test's `report.js` inlines it into each report. A color a tool needs that has no token gets one in Paper first, `--at-*` and `--at-dark-*`, then an export.
- **`fonts.css`** — Geist and Geist Mono, embedded.

Icons are Font Awesome Pro 7.3.1, Classic Regular (`far`) only, in every tool: official SVGs fetched with the `fa` CLI and inlined into each page's sprite. `.font-awesome.md` has the commands and where each tool's sprite lives.

Each tool reaches these through symlinks in its `assets/`. Claude Code copies a link's target into the plugin's install when the target is elsewhere in the marketplace, so installed tools get real files. Edit `design/`, never the links. `scripts/design-sync.py` rebuilds the token block and creates missing links (`--check` changes nothing and exits 1 if anything is stale); `bump-plugin-versions.sh` bumps every plugin that links to a staged `design/` file.

## Adding a New Skill

1. Create a directory under `plugins/<plugin-name>/skills/<skill-name>/`.
2. Add a `SKILL.md` with YAML frontmatter (`name`, `description`, `user-invokable`, `args`).
3. If it belongs to a new plugin, add the plugin entry to `.claude-plugin/marketplace.json` and create its `plugin.json`.
4. Run `bash scripts/deploy-skills.sh` to create the top-level symlink (or let the pre-commit hook handle it).

## Deployment

The top-level `skills/` directory contains symlinks to the canonical skill directories under `plugins/*/skills/*/`. This is required for `npx skills add` to discover skills.

- **`scripts/deploy-skills.sh`** — Creates and maintains these symlinks. It removes stale symlinks, detects naming collisions across plugins, and creates relative symlinks. Idempotent and safe to run repeatedly.
- **`scripts/bump-plugin-versions.sh`** — Detects which plugins have staged changes and increments their patch version in both `plugins/<name>/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`. Skips plugins whose `plugin.json` is already staged (assumes a manual version bump).
- **`scripts/design-sync.py`** — Builds `design/agent-tools.css`'s token block from the Paper export and keeps each tool's links to `design/` in place. See Design System.
- **`lefthook.yml`** — Configures pre-commit hooks that run `design-sync.py`, `deploy-skills.sh` and `bump-plugin-versions.sh` in that order, auto-staging any modified files. Run `lefthook install` after cloning to activate the hooks.
