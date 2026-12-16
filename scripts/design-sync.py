#!/usr/bin/env python3
"""design-sync.py: build the shared stylesheet's token block from Paper, and link the shared files into
each tool.

The agent-tools design system lives in design/:

  tokens.paper.css  Paper's token export (file "Agent tools design system", `get_tokens` with format css).
                    Never edited by hand: after changing tokens in Paper, export again over this file.
  agent-tools.css   The shared stylesheet. Its token block, between the `tokens:start` and `tokens:end`
                    markers, is written by this script; the rest is edited by hand.
  fonts.css         Geist and Geist Mono, embedded.

Each tool reaches them through symlinks in its assets/ (TARGETS below). When Claude Code installs a plugin
from a git marketplace it copies the file a link points to into the install, so an installed tool gets real
files; working in this repo, the links resolve to design/ itself.

Usage:
  python3 scripts/design-sync.py           rebuild the token block, create any missing links
  python3 scripts/design-sync.py --stage   the same, then `git add` what changed (the pre-commit hook)
  python3 scripts/design-sync.py --check   change nothing; exit 1 if anything is out of date
"""
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DESIGN = ROOT / "design"
PAPER = DESIGN / "tokens.paper.css"
SHEET = DESIGN / "agent-tools.css"
SHARED = ["agent-tools.css", "fonts.css"]
TARGETS = [
    "plugins/quality/skills/deskcheck/assets",
    "plugins/testing/skills/browser-test/assets",
]

START, END = "/* tokens:start */", "/* tokens:end */"
FALLBACKS = {
    "--at-font-sans": "system-ui, -apple-system, sans-serif",
    "--at-font-mono": "ui-monospace, SFMono-Regular, Menlo, monospace",
}


def token_block():
    """The :root blocks, from Paper's export.

    Paper has no modes, so its dark scheme is a second set named --at-dark-*. Here that set becomes the same
    --at-* names under the dark selectors, so a page's CSS never needs to know which scheme is on."""
    decls = re.findall(r"^\s*(--at-[\w-]+):\s*(.+?);\s*$", PAPER.read_text(), re.M)
    if not decls:
        sys.exit(f"design-sync: no --at-* tokens in {PAPER.relative_to(ROOT)}")
    light, dark = [], []
    for name, value in decls:
        if name in FALLBACKS:
            value = f"{value}, {FALLBACKS[name]}"
        if name.startswith("--at-dark-"):
            dark.append((name.replace("--at-dark-", "--at-", 1), value.replace("var(--at-dark-", "var(--at-")))
        else:
            light.append((name, value))
    known = {n for n, _ in light}
    stray = [n for n, _ in dark if n not in known]
    if stray:
        sys.exit("design-sync: dark tokens with no light token of the same name: " + ", ".join(stray))

    def body(pairs, indent):
        return "\n".join(f"{indent}{n}: {v};" for n, v in pairs)

    return "\n".join([
        START,
        "/* Built by scripts/design-sync.py from design/tokens.paper.css. Change tokens in Paper and export",
        "   them; don't edit them here. */",
        ":root {",
        "  color-scheme: light;",
        body(light, "  "),
        "}",
        '/* Dark: set data-theme="dark", or leave data-theme off to follow the OS. */',
        ':root[data-theme="dark"] {',
        "  color-scheme: dark;",
        body(dark, "  "),
        "}",
        "@media (prefers-color-scheme: dark) {",
        '  :root:not([data-theme="light"]) {',
        "    color-scheme: dark;",
        body(dark, "    "),
        "  }",
        "}",
        END,
    ])


def main(args):
    check, stage = "--check" in args, "--stage" in args
    rel = lambda p: str(p.relative_to(ROOT))
    stale, changed = [], []

    css = SHEET.read_text()
    if START not in css or END not in css:
        sys.exit(f"design-sync: {rel(SHEET)} needs the {START} and {END} markers")
    head, rest = css.split(START, 1)
    built = head + token_block() + rest.split(END, 1)[1]
    if built != css:
        stale.append(f"{rel(SHEET)}: token block differs from {rel(PAPER)}")
        if not check:
            SHEET.write_text(built)
            changed.append(rel(SHEET))

    for target in TARGETS:
        for name in SHARED:
            link = ROOT / target / name
            want = os.path.relpath(DESIGN / name, link.parent)
            if link.is_symlink() and os.readlink(link) == want:
                continue
            if link.exists() and not link.is_symlink():
                stale.append(f"{rel(link)} is a real file, not a link to design/{name}: "
                             f"move any change into design/{name}, delete it, and run again")
                continue
            stale.append(f"{rel(link)}: missing link to design/{name}")
            if not check:
                if link.is_symlink():
                    link.unlink()
                link.symlink_to(want)
                changed.append(rel(link))

    for c in changed:
        print(f"design-sync: updated {c}")
    left = [s for s in stale if "is a real file" in s] if not check else stale
    for s in left:
        print(f"design-sync: {s}", file=sys.stderr)
    if stage and changed:
        subprocess.run(["git", "-C", str(ROOT), "add", "--", *changed], check=True)
    return 1 if left else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
