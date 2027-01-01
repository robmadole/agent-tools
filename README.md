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
| **browser-test** | Your agent tests your web app by clicking through it in a real browser. You get a report showing what passed, what broke, and how it looked. |
| **bug-hunter** | Send your agent looking for bugs in a new feature before your users find them. It confirms each one in a real browser and scores how bad it is. |
| **jit-catch** | Find out what your Elixir change broke before you merge it. Your agent writes tests aimed at the behavior you didn't mean to change. |

`browser-test` usage and requirements:

- `/browser-test` has a `create` mode (generate specs from a PR/feature) and a `run` mode (execute existing specs).
- Needs [Bun](https://bun.sh). Video reports also need ffmpeg.
- The optional Jev runner also needs Google Chrome and a TypeSafe API key; without them the run falls back to Claude and says how to fix it.

### develop

Tools for writing code during development.

| Skill | Description |
|-------|-------------|
| **hobgoblin** | Compare files that are supposed to follow the same pattern. Your agent lists every place they don't match, so you can decide which differences matter. |

### quality

Tools for reviewing code quality.

| Skill | Description |
|-------|-------------|
| **deskcheck** | Review a big pull request in your browser, on your own machine. Your agent splits it into sections, hardest first, and remembers what you've already reviewed. |

### humanity

Agent to human interaction, or dealing with the wetware simians who walk on two legs.

| Skill | Description |
|-------|-------------|
| **whoa-hang-on** | For when your agent has lost you. It stops working and catches you up in small steps, checking that each one makes sense before moving on. |
| **one-at-a-time** | For when your agent hands you a wall of questions. It rewrites each one to make sense on its own, then waits for your answer before asking the next. |
| **explain-it** | Turn a technical design into an animated explainer you can step through in your browser. Your agent drafts an outline, and you approve it before it animates anything. |
| **bridge** | Keep track of several agents working in one repo. One acts as your first officer, running a board of what's moving, what's parked, and what needs you. |

`explain-it` usage:

- `/explain-it setup` prepares the repo.
- `/explain-it new <name>` starts an explainer.
- `/explain-it view [name]` opens it in the browser.

It wraps the `@explain-it/core` CLI via `npx`, so nothing needs installing.

`bridge` usage: `/bridge` writes a small `.bridge.md` on first run.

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
