# agent-tools

A [Claude Code](https://claude.ai/code) plugin marketplace package for software engineering disciplines.

## Installation

In Claude Code:

```
claude plugin marketplace add robmadole/agent-tools
```

```
claude plugin install testing@agent-tools
claude plugin install develop@agent-tools
claude plugin install quality@agent-tools
claude plugin install humanity@agent-tools
```

Using open agent skills (for other Agents):

```bash
npx skills add robmadole/agent-tools
```

## Plugins

### testing

Testing tools for developing software.

| Skill | Description |
|-------|-------------|
| **browser-test** | Orchestrate QA browser testing via Gherkin specs and Playwright MCP (up to 3 parallel instances). Run `/browser-test` in `create` mode (generate specs from a PR/feature) or `run` mode (execute existing specs). Each run asks for its runner, reports (HTML with video, HTML with screenshots, markdown) and focus checks (accessibility, responsive design). Video reports play each scenario beside its steps, with a pointer, typing and click ripples, and need ffmpeg. Responsive design replays every scenario at 320, 375 and 768px. The HTML report stays out of git, in the run's folder under the gitignored `{directory}/tmp/`, and the run offers to open it at the end. Needs [Bun](https://bun.sh). The optional Jev runner also needs Google Chrome and a TypeSafe API key; without them the run falls back to Claude and says how to fix it. |
| **bug-hunter** | Time/count-boxed bug hunt against a feature branch, combining code reading with live browser verification, ending in a scored report. |
| **jit-catch** | Generate catching tests for Elixir code changes to surface unintended behavioral regressions before they land. |

### develop

Tools for writing code during development.

| Skill | Description |
|-------|-------------|
| **hobgoblin** | Examine similar files for consistency violations and produce a list of differences. |

### quality

Tools for reviewing code quality.

| Skill | Description |
|-------|-------------|
| **deskcheck** | Local, interactive PR review: splits a branch diff into sections and serves a web UI with resumable per-section "reviewed" state. Commits that land after you review show up in a "New since review" view, grouped by commit. |

### humanity

Agent to human interaction, or dealing with the wetware simians who walk on two legs.

| Skill | Description |
|-------|-------------|
| **whoa-hang-on** | Run `/whoa-hang-on` when you've lost the thread. The agent stops, backtracks from its last message, and catches you up as a ladder of short, self-contained rungs, one per message, checking you understand each rung before climbing to the next. |
| **one-at-a-time** | Run `/one-at-a-time` when a list of questions, notes, or decisions is too much at once. The agent breaks it into single items, rewrites each one to stand alone with no cross-references or shorthand, and hands them over one per message, waiting for your answer before the next. |
| **explain-it** | Animated, step-through explainers of a technical design. `/explain-it setup` prepares the repo, `/explain-it new <name>` starts one (it asks what design it explains, then writes an outline for you to approve before animating), and `/explain-it view [name]` opens it in the browser. Wraps the `@explain-it/core` CLI via `npx`, so nothing needs installing. |
| **bridge** | Run a repo like a starship bridge: you're the captain, a session in the main checkout is the first officer, and sessions in worktrees are away teams. `/bridge` writes a small `.bridge.md` on first run. The first officer keeps a board in a pane beside the chat (what needs you, what's moving, what's parked), raises one decision at a time, and coordinates away teams over SendMessage. Click a board item to make it the subject of your next message. |

## Development

Prerequisites: [mise](https://mise.jdx.dev/)

```bash
mise install        # install tooling (lefthook)
lefthook install    # activate pre-commit hooks
```

The pre-commit hooks automatically:

- Create/update skill symlinks in `skills/` (`deploy-skills.sh`)
- Bump plugin patch versions when plugin files change (`bump-plugin-versions.sh`)

## License

MIT. See [LICENSE](LICENSE).
