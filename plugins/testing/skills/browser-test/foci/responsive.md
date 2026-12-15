---
name: responsive
label: Responsive design
description: "Every scenario played again start to finish at 320, 375 and 768px, recorded at each, and the desktop run measured as it goes: overflow, clipping, tiny targets, steps that can't be done at that size."
pass: responsive
---

## Responsive replay at {width}px

This is a **responsive replay**. The functional pass already ran these scenarios at desktop width and settled
their verdicts. You play every scenario again, start to finish, with the browser at **{width}px wide**, the way
someone on that screen would. Two things come out of it: whether each scenario can actually be done at this width,
and findings about what the layout gets wrong along the way. Nothing you record here changes a verdict.

### Before each scenario's first step

Put the page at this width, with one `{playwright tool prefix}browser_run_code_unsafe` call:

```
async (page) => page.__setWidth({width})
```

It returns `width {width}`. If you're recording video, `page.__startVideo` sets the width too, so skip this call
for scenarios you record. With more than one actor, do it on every actor's browser.

**Don't resize the browser after that.** The scenario is played at this width from start to finish, so the
recording and the screenshots show what someone at this width sees.

### Play the steps as usual, at this width

Drive and record every step as Step 1 describes, helper bridge included. Your `{report command}` already carries
`--pass responsive --width {width}`.

A step that can't be done at this width is the result this replay exists to find: a menu item hidden behind a
menu button that the spec never opens, a button pushed off screen, a dialog taller than the screen with no way to
its submit button. Record it as **failed**, with a reason that says what stood in the way ("the Settings link is
hidden behind a menu button at 375px"), and move on to the next scenario. Don't open the menu to get around it,
don't scroll sideways to reach it, and don't retry. A step that only works after a workaround a person at this
width wouldn't think of has failed.

### At each transition

A transition is a step that changes what the page is: a `Given` that lands somewhere, or a `When` that navigates,
submits, opens or closes something. `Then` steps only observe. After a transition that passed, and after the
`Then` steps that directly follow it (so a short-lived message isn't measured away), check the state it reached:

**1. Measure.** One call:

```
{playwright tool prefix}browser_run_code_unsafe with code:
async (page) => page.__measure({ file: '{responsive dir}/<slug>-<n>.json', width: {width} })
```

`<slug>` and `<n>` work as in screenshots. It returns how many problems it measured and the file it wrote them to.
When that is more than zero, record them with one call, naming the transition step:

```bash
{finding command} --scenario 'Sign in with valid credentials' --step 'When I click the "Sign in" button' --from {responsive dir}/<slug>-<n>.json
```

**2. Look.** Take a screenshot (`{playwright tool prefix}browser_take_screenshot`, `type: "png"`,
`scale: "css"`, `filename: "{responsive dir}/<slug>-<n>.png"`) and read it. Record what only looking catches,
with `--source judgment`, the screenshot attached, and the width in the summary ("Header covers the first form
field at {width}px"):

| Rule | What's wrong |
|---|---|
| `content-overlap` | elements drawn on top of each other: a header over content, a button over text |
| `content-unreachable` | something the scenario uses is gone at this width with no way to get to it |
| `layout-unusable` | no overflow, but it doesn't work: a three-word-wide column, a form that needs sideways scrolling, a dialog taller than the screen with no scroll |

```bash
{finding command} --scenario 'Sign in with valid credentials' --step 'When I click the "Sign in" button' --rule content-overlap --impact serious --source judgment --summary 'Header covers the first form field at {width}px' --screenshot {responsive dir}/<slug>-<n>.png
```

Skip a transition when you already checked the same state in this feature at this width: same URL path, same
page title and headings, and nothing new is open (no new dialog, menu, panel, banner or error).

The measured rules (`horizontal-overflow`, `viewport-zoomed-out`, `target-too-small`, `content-clipped`) come
from step 1. Don't record them again by hand.

### Findings

- `--impact` is one of `critical` (blocks the task outright), `serious` (possible only with effort), `moderate`
  (friction) or `minor` (polish).
- Add `--target '<css selector>'` when the problem belongs to one element, the shortest selector that picks it out.
  Findings with the same rule and target group across pages and widths.
- Findings never fail a step and never change a verdict. A step that can't be done fails as a step, not as a
  finding.
- Record findings only on the app's own origin, the one in the base URL.

### What this can't tell you

This is Chromium at a narrow width, not a phone. iOS Safari quirks (the `100vh` toolbar, input zoom on focus,
`position: fixed` with the keyboard up) don't show up here. Don't claim them either way.
