## Recording video

This run records each scenario as a video for people to watch when they decide whether the feature works. The
recording is cut down afterwards using your step records, so the time you spend thinking between steps is
removed. Don't hurry, and don't change how you test.

**Start recording before each scenario's first step,** Background steps included, with one
`{playwright tool prefix}browser_run_code_unsafe` call:

```
async (page) => page.__startVideo({ run: '{run dir}', feature: '{file path}', scenario: 'Sign in with valid credentials'{video width} })
```

Use the scenario name exactly as you pass it to `--scenario`. The call returns `recording <file>`. If it returns
anything else, or `page.__startVideo` is not a function, add it to `difficulties` once and test without video.

**Stop recording after the scenario's last record call,** pass or fail, before you start the next scenario:

```
async (page) => page.__stopVideo()
```

It returns `saved <file>`.

**With more than one actor,** each actor's browser records its own video. Start and stop on every actor's
prefix, not only the one at the keyboard, and pass the actor's name:

```
async (page) => page.__startVideo({ run: '{run dir}', feature: '{file path}', scenario: 'Both managers see it', actor: 'Dana'{video width} })
```

Each browser only starts recording when its own page first navigates or acts, so an actor who only watches
still gets a clip from the moment their page loads.

**While recording:**

- **Record each step as soon as it is done,** as you already do. The video is cut at your record calls. A
  record made late puts that step's frames in the wrong place.
- **Fill fields with `browser_type` or `browser_fill_form`, never with `slowly: true`.** The page types the text
  a key at a time by itself. `slowly` waits almost a second between keys.
- **Show what a `Then` step checked.** A snapshot reads the whole page, so the text it checked can be off screen
  and the video never shows it. After checking, glide it into view with its `ref` from your latest snapshot:

  ```
  async (page) => page.__lookAt('aria-ref=e12')
  ```

  It does nothing when the element is already in view. When `page.__runStep` settled the step, skip this: the
  bridge already brought the step's quoted text into view. Skip it when the step has no single element, like a URL
  or page title check. This replaces the `browser_evaluate` scroll in the screenshot instructions, if you have
  them: that one jumps, and a jump in a video loses the viewer.
- **Don't resize the browser and don't open other tabs.** The recording is of this tab at a fixed size.
