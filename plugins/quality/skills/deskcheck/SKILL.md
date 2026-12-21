---
name: deskcheck
description: >-
  Local, interactive PR review — GitHub's PR review flow running on the user's
  machine. Splits the branch diff into conceptual review sections ordered
  hardest-first, serves a web UI with syntax-highlighted collapsible diffs, and
  persists per-section/file/hunk "reviewed" state in sqlite so a review can be
  paused and resumed. Use whenever the user wants to review a pull request,
  branch, or set of changes themselves — "review this PR with me", "help me
  review these changes", "start a review of this branch", "set up a review",
  "/deskcheck" — even if they don't mention a UI or sections. Not for reviews
  where Claude is the reviewer; this skill sets up a review for a human.
compatibility: python3 (stdlib only). Optional pygments for syntax colors — prefer `uv run --with pygments` when uv is installed.
---

# Local PR Review

You do the understanding (split the diff into review sections, hardest first).
The bundled scripts do the rendering and serving. The human does the reviewing
in their browser. Your output is a `sections.json` file plus a running server —
never hand-write the UI; the template in `assets/` is the UI.

## 1. Resolve what to review

- **Target**: the merge target. Default: the repo's default *remote-tracking*
  branch (`git symbolic-ref --short refs/remotes/origin/HEAD`, e.g.
  `origin/main`; fall back to `origin/main`). Use the `origin/` ref, **not** the
  local branch — a local `main` that's behind `origin/main` produces a much
  larger, misleading diff. If the remote-tracking ref may be stale, `git fetch`
  first (or tell the user to). If the user names a different ref ("against
  develop", "vs release/2.0"), use that.
- **Scope**: the whole diff by default. If the user names files, directories,
  subjects, or features, build sections only from those.
- **Diff base**: always the merge base. The scripts run
  `git merge-base <target> HEAD` themselves — pass `--target <branch>` and
  don't worry about two-dot vs three-dot. Uncommitted changes are included.

If `git diff --stat $(git merge-base <target> HEAD)` is empty, tell the user
there's nothing to review and stop.

## 2. Workspace (this is what makes resume work)

```
WS=~/.deskcheck/<repo-dir-name>/<branch-with-/-as-->
mkdir -p "$WS"
```

If `$WS/sections.json` already exists, this is a **resume**: skip section
generation entirely (their progress lives in `$WS/review.db` and shows up
automatically) and go straight to step 4. Only regenerate sections if the user
explicitly asks. Review marks are content-addressed (hunk marks key on a hash
of the hunk's content, file marks on the file's patch hash), so they survive
regeneration, hunk reshuffling, and the move of a file the branch added, and automatically invalidate when the
underlying change actually changes — a file whose mark went stale shows a
"changed since review" badge.

On a resume — and whenever drift folds in new files — also check for notes the
reviewer left: `scripts/notes.py --workspace "$WS" count`. If it's above zero, tell the
user ("you have N local notes") and offer to read them (`… list`) — see
**Local notes** below. While the drift/notes Monitor (§4) is running a new note
also wakes you live via a `PRIVATE_NOTE_ADDED` line; the resume count still
matters for notes left while nothing was watching (e.g. between sessions).

## 3. Build sections.json — the actual thinking

This is the step where you earn your keep, so read the diff for real:
`git diff --stat --no-renames` for the shape, then the full diff (file by
file for big branches). The mission is to shorten the review and save the human energy — a
flat alphabetical file list hides the connections; your sections reveal them.

A good section is a reviewable unit of *meaning*:

- a feature or concept **plus its tests** (reviewing code next to its tests is
  cheaper than meeting them 40 files later)
- a security- or money-relevant surface that deserves undivided attention
- a batch of similar mechanical changes (renames, import moves, formatting,
  generated files, lockfiles) — collapse the boring into one easy section
- sections may overlap: a file or hunk can appear in several sections when it
  genuinely belongs to both (state is global, so marking it reviewed in one
  place marks it everywhere)

Difficulty is *review effort*, not code size — rate 1–5 and **order the
sections array hardest first** (the server renders in array order; reviewer
energy is highest at the start):

- 5 — novel/complex logic, security surfaces, migrations, concurrency
- 4 — substantial features with cross-module interplay
- 3 — straightforward new code and its tests
- 2 — simple additive changes, config, templates
- 1 — mechanical: renames, formatting, lockfiles, generated output

Aim for 3–10 sections. **Coverage check**: every file in
`git diff --stat --no-renames` must land in at least one section (unless the user narrowed scope) — add a
final low-difficulty "Everything else" section rather than silently dropping
files.

Write `$WS/sections.json`:

```json
{
  "title": "Short human title for the PR",
  "branch": "feature-branch-name",
  "sections": [
    {
      "id": "kebab-slug",
      "title": "Human title",
      "difficulty": 5,
      "summary": "One or two short spoken sentences; see Summaries below.",
      "files": ["lib/foo.ex", "test/foo_test.exs"],
      "extra_hunks": [{"file": "lib/router.ex", "index": 2}]
    }
  ]
}
```

**Summaries.** Write each one the way you'd tell a workmate about the section
out loud, leaning over their desk: what it does and, if there is one, the thing
to watch for. One or two short sentences, about 30 words at most. No function,
class, file or variable names, no code in backticks, no line numbers; the diff
below shows all of that. Say "the webhook handler now ignores repeat
deliveries", not "`handle_webhook()` checks `delivery_id` against
`seen_deliveries` before dispatching". The same goes for summaries passed to
`sections.py --summary` later.

- Good: "Refresh tokens now rotate every time they're used, and the old one gets
  revoked. Worth checking what happens if two requests race with the same
  token."
- Too much: "Modifies `issue_token()` to accept a `rotate_from` parameter and
  calls `revoke()` on the prior token, updating `validate()` to reject revoked
  tokens; also adds tests in `test_tokens.py` covering rotation, revocation and
  expiry edge cases."

`files` pulls in every hunk of those files. `extra_hunks` pulls single hunks
from files that mostly belong to another section (e.g. the one route added in
a router file). Hunk `index` is 0-based in diff order — check with
`scripts/render_diff.py --repo <repo> --target <target> --file <path> --json`
or by counting `@@` blocks in `git diff --no-renames <merge-base> -- <path>`.
The scripts turn rename detection off, so a renamed file is a deleted old
path plus an added new path. Put both paths in the same section.

For a **scoped review** (user named a subset), also set a top-level
`"scope": ["path/prefix", ...]` (git pathspecs). The server uses it to limit
drift detection (below) to the reviewed area — without it, every out-of-scope
changed file would be flagged as unsectioned.

## 3.5 Draw a diagram for the hard sections

Only if the **`diagram-design`** skill is installed — check your available-skills
list for it. It isn't installed everywhere. If it's missing, skip this whole step
and go straight to §4; the review works exactly the same without it, and no
diagram is far better than a hand-drawn one.

A section diagram is orientation: it explains **the mechanism the section
changes**, not its file list (the sidebar's files drawer is the file index). Draw
one only where a reviewer actually needs the orientation:

- Sections with `difficulty >= 4`, hardest first, **cap 3**. Never the synthetic
  `_unsectioned` section.
- Skip any section that already has `$WS/diagrams/<id>.svg` — resume is free.

**Then ask before drawing.** Diagrams are the most expensive thing this skill
does — each one is a subagent that loads diagram-design's whole instruction set
plus a type reference before it draws — and they're worth it on some branches
and not others. That's the reviewer's call, not yours, so put it to them with
**AskUserQuestion**: name the eligible sections so they can judge, and offer

- draw all of them (however many are eligible, up to the cap of 3),
- draw only the hardest one, and
- skip diagrams entirely.

Collapse to a straight yes/no when only one section is eligible. Ask **once**
per review: if they declined, don't raise it again when drift later promotes a
section; if they accepted, draw for newly-eligible sections without re-asking.
Skip the question outright — and this whole step — when nothing is eligible, or
when every eligible section already has its `.svg` from an earlier run.

Prefer **one subagent per section, launched in parallel**, each invoking
`diagram-design`. That keeps its ~600 lines of instructions plus a per-type
reference out of this session's context, which has to live on for the whole
review watching drift and notes. If subagents aren't available, invoke the skill
inline, one section at a time.

Give each one: the section's title, its summary, and its diff — then

- **Type**: pick the visual type from diagram-design's catalog that fits what
  this change *does* — sequence for a request path, flowchart for new branching,
  state machine for a new lifecycle, architecture for new components, data flow,
  dependency graph. Don't force one shape onto every section.
- **Subject**: the mechanism the branch introduces or changes, and what deserves
  scrutiny while reviewing it. The accent colour (1–2 nodes, not five) marks the
  parts that changed.
- **Style**: use the default profile, **skip the first-time branding gate, and
  ask no questions** — nobody is waiting to answer them. Palette matches the
  review UI's light theme: paper `#FDFCFA`, ink `#23211E`, muted `#6E6860`,
  accent `#2F6F6A` (teal). Always this light palette, with a paper background
  rect: the UI shows diagrams on a light plate in dark mode too, so one drawing
  serves both themes.
  Size: the **`doc-inline` preset** (`viewBox="0 0 960 600"`) with the
  **`presentation` type ramp** (16px node names, 12px sublabels, 12px arrow
  labels) — not the standard ramp. The review column is 880px and the diagram
  area inside it ~840px, so the diagram renders at ~0.87 scale to fit without
  sideways scrolling; the bigger ramp keeps the labels comfortably legible once
  it's scaled down.
- **Never hand-author the SVG.** Tell each subagent: invoke the
  `diagram-design` skill, and if it can't load it, stop and say so rather than
  drawing anything itself. A hand-rolled diagram looks legitimate in the UI
  while being off-system and unreviewed — the one outcome worse than no diagram.
  If a section's draw fails, skip that section, don't retry, and mention it once
  at handoff rather than silently shipping two diagrams where you meant three.
- **No browser, at any point.** Don't open, serve, preview, screenshot, or
  Playwright-render anything. diagram-design's §6/§9 point at
  `scripts/verify-geometry.py` for the label-mask rule, but that script only
  exists in a repo checkout, not an installed skill — **skip it, and don't
  substitute a live render for it.** The installed skill's own
  `python3 <skill-dir>/scripts/self_check.py <file>` is static, needs no
  browser, and is the only verification to run. Don't export a PNG either
  (diagram-design's §12 calls export manual and unprompted-never).
- **Output — the SVG is the deliverable, the HTML is scaffolding.**
  diagram-design's §12 always writes a self-contained `.html`; let it, but into
  a scratch/temp dir, **never the user's repo**. Extract its first
  `<svg …>…</svg>` block and write that, alone, to
  `$WS/diagrams/<section-id>.svg` (`mkdir -p "$WS/diagrams"` first). No XML
  prolog and no font `@import`: the block is self-contained and the page
  supplies the fonts. Then **delete the scratch HTML and any stray PNG** — the
  `.svg` is the only artifact anyone wants, and leftovers just accumulate.

**Shut the drawers down.** Once each subagent has reported and its `.svg` is on
disk, stop it (`TaskStop` with the agent's name). They otherwise sit idle for the
rest of the review — which lasts as long as the server does — and a stray agent
can wake up later and redraw over a diagram you've already accepted.

The server inlines whatever `.svg` files are in that directory on every page
load, so a diagram drawn later — after handoff, or when a `DRIFT_DETECTED`
fold-in creates or promotes a section to difficulty ≥ 4 — reaches the reviewer
on their next refresh. No restart, same as every other mid-review edit.

## Drift: new commits and working-tree edits mid-review

The server re-resolves the merge base and re-diffs on every page load, so
content changes to sectioned files just appear (and content-hash marks
invalidate where the content really changed). Files that change but appear in
no section are collected automatically into a synthetic **"Unsectioned
changes"** section at the top, next to "New since review" — reviewable
immediately, so nothing escapes.
With `--watch-drift` the server also prints `DRIFT_DETECTED` (and keeps serving)
to wake you via the Monitor (see step 4). When that fires — or the user mentions
drift, or you see unsectioned files on a resume — read the new files' diffs and
fold them in **via the CLI, not by
rewriting the JSON**: `scripts/sections.py --workspace "$WS" add-files <id>
<paths…>` (or `add-section` first if none fits). The server picks the edit up
on the next reload, and existing marks survive because keys are
content-addressed. Brand-new files must be `git add`ed (or `git add -N`) to
show up at all — `git diff` can't see untracked files.

Once the reviewer has finished some files, later commits also show up in a
**"New since review"** view at the top of the page: each file whose diff
changed after its review finished, under the commit that changed it last,
plus uncommitted edits. It's built from marks alone (`review_points` in
`review.db`, recorded when a file's last hunk is covered), so there is
nothing to fold in for it. Mention it when the user comes back to a review
after new commits.

The reverse direction needs no signal: a sectioned file that stops differing
from the target (reverted, or its change landed upstream) renders as a grayed
"no longer in diff" row and counts for nothing. Clean these with
`scripts/sections.py --workspace "$WS" prune --repo <repo> --target <target>`
— it removes them and tells you which sections went empty. (A file *deleted
by the branch* is different — that still has a real deletion diff to review.)

## 4. Serve and hand off

```bash
PY="python3"; command -v uv >/dev/null && PY="uv run --with pygments"
$PY <skill-dir>/scripts/server.py --workspace "$WS" --repo <repo-root> \
    --target <target> --watch-drift
```

Run it as a **tracked background task** (so a genuine crash or kill reaches you
as a task-exit notification — see drift below). The server binds a free port
(no `--port` needed) and prints `Serving on http://127.0.0.1:<PORT>` to stdout
on startup. Read that line from the background task's **output file** to learn
the actual port — use it for the curl check, the browser open, the URL you give
the user, and as the file the drift Monitor tails.

When the branch has a PR, add `--github-sync --watch-comments` too:
`--watch-comments` ETag-polls the PR every 60s (304s are rate-limit-free) and
auto-refreshes comments.json when comment counts change; the UI then shows a
"New comments — reload" pill.

**Watch for drift and notes.** With `--watch-drift`, whenever changed files
appear that no section covers (stable across two 30s polls), the server prints a
single `DRIFT_DETECTED: N unsectioned file(s): <paths>` line **and keeps
serving** — it never dies, and the user's browser stays live. It also prints a
`PRIVATE_NOTE_ADDED` / `PRIVATE_NOTE_EDITED` / `PRIVATE_NOTE_DELETED` line (each
`note #<id> at <path>:<line>`) the instant the reviewer saves, changes, or
removes a private note, and a `REVIEWER_MESSAGE: {json}` line when the reviewer
sends you a message from the `:` dialog. Start a **persistent Monitor** on the
server's output file so all of them reach you the moment they happen:

```bash
tail -f <server-task-output-file> | grep -E --line-buffered 'DRIFT_DETECTED|PRIVATE_NOTE_|REVIEWER_MESSAGE'
```

A `DRIFT_DETECTED` line is your cue to read the listed paths, fold them into
sections with `scripts/sections.py … add-files <id> <paths>` (§3), and tell the
user what was added. **No restart, no relaunch, no port juggling** — the server
re-reads `sections.json` and re-diffs on every request, so the reviewer sees the
update on their next refresh or scroll.

A `PRIVATE_NOTE_*` line means the reviewer touched a note mid-review. On `ADDED`
or `EDITED`, read the current note with `scripts/notes.py … list`, act on it,
and `resolve` it — the **Local notes** flow you'd otherwise run on resume, now
without waiting for a resume or a ping. On `DELETED` the reviewer withdrew it: if
you hadn't acted yet, just drop it (there's nothing left to resolve).

A `REVIEWER_MESSAGE` line is the reviewer talking to you directly, not pinned
to a line. The JSON holds `body` and `context` — the `section`, `file` and
`hunk` header they had keyboard-focused, any of which may be missing (an empty
`context` means nothing was focused). Treat it like a message typed into this
conversation: answer or act on it, using `context` to know what "this" means.
Nothing is stored server-side; the Monitor event is the only copy, so there is
nothing to resolve.

A branch under active development trips this again and again; frequent drift is
the churn this exists to surface, never a reason to stop watching. **Keep the
Monitor running for the whole review** — dropping it silently blinds you to
every new change and defeats the point.

Two signals, both push (no polling): the **Monitor** delivers drift while the
server keeps serving; a **task-exit notification** means the server *genuinely
died* (crash, OOM, a `git` blow-up, the user killed it — not drift anymore).
Only a real death warrants a relaunch — reuse `--port <the port from the
"Serving on" line>` so the open browser tab reconnects, keep `--watch-drift` on,
and restart the Monitor on the new task's output file. (The Monitor greps only
`DRIFT_DETECTED`, not crash signatures, precisely because the task-exit
notification already covers death — don't widen it.)

**GitHub sync**: when the branch has a PR (`gh pr view` succeeds), add
`--github-sync` to the server command — local *file* marks then mirror to the
PR's per-file "Viewed" checkboxes on github.com (fire-and-forget; hunk and
section marks stay local since GitHub has no such granularity).

**GitHub comments**: if the branch has a PR (`gh pr view` succeeds), also run
`scripts/fetch_comments.py --workspace "$WS" --repo <repo-root>` — it writes
`comments.json`, and the UI shows the PR conversation in a collapsed panel up
top plus inline comments anchored to their hunks (falling back to the file
when the anchor line left the diff). Rerun it whenever the user wants fresh
comments. Skip silently when there's no PR or no `gh`.

When a PR exists, the reviewer can also **post** back from the UI: clicking a
diff line's number opens a composer that creates a new inline review comment,
and every inline thread carries a **"Reply…" field** at its foot for threaded
replies. On the reviewer's **own** comments, quiet `Edit` and `Delete`
(the browser asks to confirm a delete) tools sit at the comment's top-right, beside an
open-on-GitHub link. All go through `gh` (POST/PATCH/DELETE on the line-based
`pulls/{n}/comments` API) and take effect **immediately** — one GitHub
notification each, no pending-review batching. The compose/edit/delete
affordances only appear when a PR is present; without one the UI is read-only as
before. Inline comments render as **threads** — an avatar-gutter root plus
replies nested under a thread line, grouped by `in_reply_to_id` (GitHub keeps
review threads flat, so replies always attach to the thread root).

Using the port from the server's `Serving on …` line, verify with
`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:<PORT>/` (expect 200),
then open the browser (`open http://127.0.0.1:<PORT>/` on macOS) and tell the
user:

- the URL, and that the review lives entirely on their machine
- progress saves on every click; killing the server loses nothing — rerun the
  skill on the same branch to resume
- they can leave **private notes** on any line (the line-number `+` →
  "Private note") — local-only, never sent to GitHub. While the review is live
  you're notified the moment they save one (the Monitor, §4) and can act right
  away; you read notes back with `scripts/notes.py`. They can still just ask
  ("write up my notes", "turn my notes into PR comments") to trigger a batch.

Leave the server running; don't kill it when the conversation moves on.

## Local notes (private, and readable by you)

Separate from GitHub comments, the reviewer can leave **local notes** —
private, line-anchored annotations that never touch GitHub and need no PR. In
the UI, the line-number "+" opens a composer with a **PR comment | Private
note** toggle (note-only when there's no PR); notes render as plum-accented
cards inline, marked "saved locally". They live in
`$WS/review.db`, so **you can read them and act on them** when the user asks
("write up my notes", "turn these into PR comments", "start fixing what I
flagged"):

```bash
scripts/notes.py --workspace "$WS" list            # open notes, "[#id] file:line — body"
scripts/notes.py --workspace "$WS" list --format json
scripts/notes.py --workspace "$WS" count           # open count, for the resume nudge
scripts/notes.py --workspace "$WS" resolve 3 7     # mark #3 and #7 handled
scripts/notes.py --workspace "$WS" list --all      # include resolved (the record)
```

**Resolve a note once you've acted on it.** After you make the fix, post the
comment, or otherwise satisfy a note, run `resolve <id…>` (ids are the `#N` in
`list`). Resolved notes drop out of the UI on the reviewer's next load and stop
showing in `list`/`count`, so they never get re-processed — but they stay in
the db (`list --all`) as a record of what you addressed. Resolve only the notes
you genuinely handled; leave the rest open. (The reviewer can still hard-delete
a note from the UI; resolve is your soft "done".)

With the drift/notes Monitor running (§4), a saved, edited, or deleted note
**pushes** you a `PRIVATE_NOTE_*` line so you can act on it live. Without it —
before you've re-armed the Monitor on a resume, or for notes left between
sessions — it's pull: read them on demand when the user asks, and surface the
count on resume (step 2).

## UI semantics (so you can explain them)

Marks are independent per level, collapse is the shared effect: marking a
**hunk** reviewed collapses that hunk; marking a **file** reviewed collapses
the file but does not mark its hunks; marking a **section** reviewed collapses
the section but does not mark its files or hunks. Anything collapsed can be
reopened from its capsule's chevron (or by clicking a file or hunk header). The left nav lists sections with a per-section
progress bar counting hunks *covered* — a hunk counts when it or its whole
file is marked reviewed. When every changed file is sectioned (no drift) and
every hunk is covered, the progress bar in the side bar's footer turns into a
check. Marking a file also snapshots its content (as git's diff presents
it — staging-proof); when the file later changes, the UI shows only the
**changes since your review** (with a toggle to the full diff) instead of
resurfacing the whole file. Marks with no stored snapshot are reconstructed
from git history — the mark's content hash fingerprints the reviewed diff, so
the matching commit's content is recovered automatically; only marks made
against never-committed working-tree states fall back to the full diff. Files pulled in via `extra_hunks` show only their
hunk's mark button (the rest of that file belongs to another section), and a
file whose content changed after being marked shows a "changed since review"
badge instead of staying silently reviewed.

Collapsed context between hunks (and above the first hunk / below the last)
shows a clickable "↕ N hidden lines" strip that unfolds those lines in ~20-line
chunks (served from `/api/context`). When a PR exists,
hovering a **new-side** diff line's number shows a "+" to add an inline comment
(the old side offers it only on pure-deletion rows, so context lines don't show
two identical buttons), and each thread has a "Reply…" field at its foot (see
the GitHub section).

When a PR's comments live inside a collapsed hunk, file, or section, a
**comment-count badge** (💬 N) on that header surfaces them so they aren't lost
behind the collapse. Threads already **resolved** on GitHub collapse into a
quiet "Resolved · N" bar (click to expand) and drop out of the badge count — so
the badge counts only *unresolved* discussion. Resolution is read from GitHub
by `fetch_comments.py` (via GraphQL, which is the only API that exposes it);
rerun it to refresh resolved state. With a PR, the reviewer can **resolve /
unresolve** a thread from a button in its foot (opposite Reply) — it runs the
GraphQL mutation, refreshes comments, and reloads.

**Keyboard shortcuts** — a ⌨ button at the top-right (and the `?` key) opens a
shortcuts panel. The keys walk one top-to-bottom checklist: a file's hunks,
then the file, then the next file, and once a section's files are done, the
section. `j`/`k` go to the next/previous item not yet reviewed, `m` marks the
focused item reviewed and goes to the next, `Space`/`Shift+Space` scroll the
diff pane half a page down/up, `:` opens a centered dialog to send Claude a
message (see `REVIEWER_MESSAGE`, §4), `Esc` closes the panel or clears
focus. The focused item gets a highlight outline and is expanded if it was
collapsed (one taller than the screen lands with its top in view); keys are
ignored while typing in a comment composer. Two tabs grow out of the outline:
an eye on its left edge (what `:` attaches) and the keys that act on the item
(`j`/`k`, `m`, `?`) at its top right.

**Floating bar** — when a hunk or file is taller than the screen and its head
has scrolled away, a glass bar floats at the bottom right of the reading
column: the file, how far through (lines of a hunk, hunks of a file), and per
level a capsule to jump back to its head or mark it reviewed (marking first
jumps to the head, then checks it off there). Both capsules are always there;
one that doesn't apply (no long hunk under you, say) is disabled and drawn
faint and flat, so the bar keeps its shape. It stays clear of the page's own
buttons. The bar is anchored to the hunk (or file) it's about: when that
item's end scrolls up, the bar rides up with it in the item's bottom right
corner instead of floating past it, then fades out as the item leaves.

## Scripts

- `scripts/server.py` — the review server (stdlib http.server + sqlite)
- `scripts/render_diff.py` — standalone: file + target → syntax-highlighted
  HTML hunks (used by the server, also composable on its own)
- `scripts/sections.py` — CRUD CLI for sections.json (list / show /
  add-section / update-section / remove-section / add-files / remove-files /
  add-hunk / remove-hunk / prune). Author the initial sections.json with one
  Write (rich summaries belong in prose); use this CLI for every edit after
  that — cheaper and safer than rewriting the file
- `scripts/fetch_comments.py` — pull a PR's inline + conversation comments
  from GitHub (via `gh`) into the workspace's comments.json
- `scripts/notes.py` — read the reviewer's local notes out of `review.db`
  (`list` as markdown/json, `count`), and `resolve <id…>` the ones you've acted
  on so they drop from the UI (kept in the db via `list --all`)
- `scripts/selftest.py` — end-to-end smoke test in a throwaway repo; run it if
  you suspect the plumbing (prints `PASS`)
- `scripts/fixture.py` — maintainer harness for iterating on the review UI:
  builds a throwaway git repo with a real diff, which you serve with the real
  `server.py`, then drives through named state transitions (`change-reviewed-file`,
  `add-binary`, `add-unsectioned-file`, `mark-all`, `add-comment`, …) so any UI
  state can be reproduced live. `fixture.py state` prints the transition menu;
  `fixture.py --check` self-tests. Not used in the review flow itself. To
  exercise the real-PR write features (comment posting, `--github-sync`,
  `--watch-comments`), `fixture.py push-remote` publishes the built fixture to a
  throwaway GitHub repo and ensures its PR, then serve that clone with
  `server.py`; `fixture.py reset-comments` wipes the PR's comments between runs.
