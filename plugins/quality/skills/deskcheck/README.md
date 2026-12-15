# deskcheck — feature inventory

Local, interactive PR review: GitHub's review flow running on your machine,
with an LLM doing the sectioning and a dumb stdlib server doing the serving.
Built 2026-07-22 → 2026-07-24.

## Review model
- **LLM-authored sections** — the diff is split into conceptual review units
  (feature + its tests, security surfaces, mechanical rename/generated chaff),
  each rated 1–5 for *review difficulty* and ordered hardest-first, so reviewer
  energy goes where it matters. Sections may overlap; single hunks can be
  pulled into a section via `extra_hunks`.
- **Three independent mark levels** — hunk, file, section. Marking collapses
  that level only; nothing cascades. Anything collapsed reopens by clicking
  its header.
- **Content-addressed marks** — hunk keys hash the hunk's content; file keys
  hash the file's patch. Marks survive re-sectioning and hunk reshuffling, and
  auto-invalidate when content actually changes. A file the branch added and
  then moved keeps its marks: `follow_moves()` copies them, with its snapshot
  and review point, to the new path when the hashes match. A file from the
  target that was edited and then renamed starts over (renames are off, so its
  diff is the whole file). (Legacy positional keys are migrated on server
  start.)
- **Coverage counting** — a hunk counts as covered when it *or its file* is
  marked. Per-section progress bars + overall counter.
- **Review footer bar** — the side bar's pinned footer carries the PR title,
  branch and a progress bar that fills as hunks are covered and turns into a
  check only when every changed file is sectioned (no drift) and every hunk is
  covered; the section list then dims so the check leads.
- **New-file collapse** — a brand-new single-hunk file shows one button (file
  and hunk are the same review unit) and a new-file icon.
- **Changes since your review** — marking a file snapshots its content
  *as git's diff presents it* (clean filters/staging-proof). When the file
  later changes, the UI shows only the delta since your snapshot (with a
  toggle to the full diff). Marks that predate snapshots are reconstructed
  from git history by matching the mark's content-hash fingerprint against
  branch commits. Byte-identical content that merely moved says so.
- **New since review** — when commits land after a review, a view at the top
  lists every file that changed after its review finished, grouped under the
  commit that changed it last (oldest commit first), then uncommitted edits.
  Each file is the same block the sections render, with the same marks, so a
  whole-file mark shows only the delta. A "Show this commit's diff" toggle
  shows a commit's own changes, read-only. A file's review point (branch HEAD
  + its diff hash) is recorded when its last hunk becomes covered; a rebase
  that drops that commit moves the file to a "History rewritten" group.
- **Persistence & resume** — everything lives in
  `~/.deskcheck/<repo>/<branch>/` (sqlite + sections.json + comments.json).
  Kill anything, rerun the skill, resume with all marks intact.

## Diff rendering
- GitHub-style tables: line numbers, add/del tinting, horizontal scroll
  (no wrapping).
- Syntax highlighting via pygments (`uv run --with pygments`, plain-text
  fallback), plus **word-level intra-line emphasis** — changed characters
  within modified line pairs get the darker tint, via difflib +
  token-offset splitting.
- Sticky file headers while scrolling a long file.
- **Expandable context** — collapsed lines between hunks (and above the first
  hunk / below the last) show a clickable "↕ N hidden lines" strip that unfolds
  them in ~20-line chunks. Rows come from `new_side` (the full file exactly as
  the diff presents it), highlighted through the same pipeline. The trailing gap
  is added at hydration, when `/api/filediff` reports the file's line count, so
  it appears only when the last hunk doesn't already reach EOF.
- Renders working tree + staged changes (diff vs merge-base, re-anchored per
  page load).
- **Markdown Code | Rendered switch** on `.md` file headers. Docs open
  Rendered (files changed since your review open on Code, for the delta); a
  modified doc's Rendered view is a rich diff
  (base and current sides rendered by GitHub's `/markdown` API, cached by
  content hash, then diffed in the page by the vendored
  `assets/visual-dom-diff.js` — rebuild steps in its header comment).

## Performance
- **Lazy diffs** — the page ships structure only (~80 KB); hunk bodies load
  via IntersectionObserver as they approach the viewport. Placeholders are
  sized from hunk line counts so the scrollbar and jumps are accurate.
- **Render cache** — hunk HTML cached in sqlite keyed by path + content hash
  (invalidation is free). Page build uses one bulk `git diff`. ~0.08s loads.
- **No rename detection**: every `git diff` runs with `--no-renames`, so the
  bulk page diff and the per-file diff agree on hunk IDs. A renamed file shows
  as the old path deleted and the new path added.

## Navigation & UI
- The side bar resizes from a grip on its right edge (drag, or ←/→ when
  focused; double-click resets), remembered across reviews.
- Floating glass side bar: sections with a **difficulty pentagon** (five
  wedges, filled clockwise; a solid pentagon with a check once reviewed) and a
  progress bar with the section's hunk total. It follows your reading, and
  each row's **••• menu → Show files** opens a **files drawer** beside the bar
  (folders, a check on reviewed files, left-side ellipsis so filenames stay
  readable, click to jump to the file in that section). **Show comments**
  opens the same drawer with the section's comment threads and private notes;
  click one to jump to it. Only one drawer is open at a time. The unsectioned
  changes have no difficulty yet, so their pentagon lights one wedge at a time.
  The ••• menu also has **Mark everything reviewed** for the section.
- A section's open-comment count sits right after its pentagon; click it to
  open the comments drawer.
- Sections read like an article on one column — title, summary, then each
  file's diff — with wide gaps between sections.
- Copy-path button and **GitHub deep link** (`#diff-<sha256>`) beside every
  file name.
- Marking a file scrolls the viewport to its collapsed header (no stranding).
- An **expand / review capsule** on every hunk, file and section: the left
  half opens and closes it, the right half marks it reviewed (teal when on).
- Keyboard focus is a teal ring with an **eye badge**: what `:` attaches when
  you message Claude.
- Light and dark schemes — Light, Dark or Auto (follows the OS) from the
  footer's ••• menu, remembered across reviews — Geist / Geist Mono, and Font
  Awesome Pro Classic Regular icons throughout.

## Live repo awareness
- **Drift detection** — files changed-but-unsectioned are collected into a
  synthetic "Unsectioned changes" section on every load; nothing escapes
  review. With `--watch-drift`, the server prints `DRIFT_DETECTED` (debounced)
  and **keeps serving**; Claude watches that stdout with the Monitor tool and
  folds the new files into sections via the CLI — live, no restart.
- **Retired files** — a sectioned file that stops differing renders as a
  grayed "no longer in diff" row; `sections.py prune` cleans them.
- **Uncommitted-state badges** — blue `staged` / `edited` / `staged + edited`
  pills from `git status --porcelain`, so you know what might still move.
- **Reconnecting overlay** — any failed XHR shows a centered spinner overlay,
  probes every 2s, and reloads when the server returns. The server no longer
  dies on drift, so this only appears if it genuinely stops — after ~15s the
  overlay escalates to an actionable "server stopped — ask Claude to restart"
  message.

## Local notes
- **Private, line-anchored notes** — separate from GitHub comments and needing
  no PR. The line-number "+" opens a composer with a **PR comment | Private
  note** toggle (note-only when there's no PR); notes render as plum-accented
  cards inline ("saved locally"), with edit/delete. Stored in
  `review.db`, so the agent can read and act on them via
  `notes.py list|count`. With the drift Monitor running, add/edit/delete each
  emit a `PRIVATE_NOTE_*` line so the agent is notified live; otherwise it's
  pull (read on demand, count surfaced on resume). The gutter "+" is always
  live because a note needs no PR.
- **Message Claude (`:`)** — a centered dialog for a message that isn't
  pinned to a line. The server prints it as one `REVIEWER_MESSAGE: {json}`
  line (body plus the keyboard-focused section / file / hunk) for the Monitor
  and stores nothing: fire-and-forget, the agent keeps the copy.
- **Resolve when handled** — after the agent acts on a note it runs
  `notes.py resolve <id>`; resolved notes drop out of the UI and out of
  `list`/`count` (so they're never re-processed) but stay in the db
  (`list --all`) as a record. A soft "done", distinct from the reviewer's
  hard delete.

## GitHub integration
- **PR comments** — `fetch_comments.py` pulls inline + conversation comments;
  bodies rendered to HTML by GitHub's own `/markdown` API (GFM, mentions).
  Inline comments are spliced into the diff directly under their line;
  out-of-diff anchors fall back to the file with a note. Conversation lives
  in a collapsed panel up top.
- **Create / reply / edit / delete comments** — with a PR present, clicking a
  diff line's number opens a composer that posts a new inline review comment,
  and every thread carries a "Reply…" field at its foot. Your **own** comments
  get quiet `Edit` and `Delete` (the browser asks to confirm a delete) tools at the top-right,
  beside an open-on-GitHub link. All go through `gh` (POST/PATCH/DELETE on the
  line-based `pulls/{n}/comments` API) and take effect immediately; new/edited
  bodies render their GFM optimistically while `comments.json` refreshes in the
  background. Hidden when there's no PR.
- **Threaded replies** — inline comments group into GitHub-style threads with an
  avatar gutter: a root (anchored to its line) and replies nested under a thread
  line, each showing the author's GitHub avatar (a colored initial when the image
  can't load). Replies resolve to their thread root by walking `in_reply_to_id`
  (GitHub flattens threads to one level, so a reply-to-a-reply still lands in the
  same thread).
- **Comment subscription** — ETag-conditional polling (304s are rate-limit
  free) auto-refreshes comments.json on count changes; the UI shows a
  "New comments — reload" pill. Manual refresh via the rotate icon button.
- **Viewed sync** (`--github-sync`) — local file marks mirror to the PR's
  per-file Viewed checkboxes via the `markFileAsViewed` GraphQL mutation,
  fire-and-forget.
- PR box in the nav with a deep link to the PR.
- **Comment-count badges** — a 💬 N badge on each section/file/hunk header
  surfaces comments that would otherwise be invisible inside a collapsed unit
  (counts root + replies per thread).
- **Resolved threads** — threads resolved on GitHub (read via GraphQL, the only
  API that exposes `isResolved`) collapse into a "Resolved · N" bar (click to
  expand) and drop out of the badge count, so the badge means unresolved
  discussion. **Resolve / Unresolve** from a button in the thread foot (opposite
  Reply) via the `resolveReviewThread` / `unresolveReviewThread` mutations,
  then a comments refresh + reload — mirrors the comment-write flow.

## Tooling
- `scripts/server.py` — stdlib http + sqlite; flags: `--watch-drift`,
  `--github-sync`, `--watch-comments`, `--port`.
- `scripts/render_diff.py` — standalone file→HTML-hunks renderer (composable).
- `scripts/sections.py` — CRUD CLI for sections.json (sections, files,
  extra hunks, prune) so edits cost commands, not JSON rewrites.
- `scripts/fetch_comments.py` — PR comments → comments.json.
- `scripts/notes.py` — read local notes from review.db (`list` md/json, `count`),
  `resolve <id…>` handled ones (`list --all` keeps the record).
- `scripts/selftest.py` — end-to-end smoke test in a throwaway repo (render,
  serve, marks, migration, drift, delta, backfill, badges, notes): prints `PASS`.
