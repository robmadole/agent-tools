Before each `record` call, capture the page and attach it:

1. On an assertion step, bring what it checked into the viewport. A click or a fill scrolls its
   own target into view, but an assertion read from a snapshot doesn't scroll, so the text it
   checked can sit below the fold and the screenshot won't show it. Call
   `{playwright tool prefix}browser_evaluate` with the checked element's `ref` from your latest
   snapshot as `target` and
   `function: "(el) => { const r = el.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) el.scrollIntoView({ block: 'center' }); }"`.
   It does nothing when the element is already in view. Skip it when the assertion has no
   single element, like a URL or page title check.
2. `{playwright tool prefix}browser_take_screenshot` with `type: "png"`, `scale: "css"`, and
   `filename: "{run dir}/shots/<slug>-<n>.png"`
3. add `--screenshot {run dir}/shots/<slug>-<n>.png` to the record command

With more than one actor on the page, take it from the prefix of whoever is at the keyboard
and name the file `<slug>-<n>-<actor>.png`, the actor lowercased. Someone reading the filmstrip
has no other way to tell whose screen a frame is, and that is the one thing a two-actor
scenario exists to show.

`<slug>` is the scenario name lowercased with every run of non-alphanumeric characters replaced
by a single hyphen. `<n>` counts the steps you run in that scenario from 1, Background steps
included — it only has to make the filename unique, nothing reads it back.

Screenshot **every** step, including assertion steps whose page looks identical to the step
before. A filmstrip with holes in it is worse than one with repeated frames, and a missing
screenshot is indistinguishable from a step you never ran.

Use `png` and `scale: "css"`, not `webp` or `device`. PNG is lossless — designers open these
at full size to check pixels — and on flat UI screenshots it is also the smaller file.
