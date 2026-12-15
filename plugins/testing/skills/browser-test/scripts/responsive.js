// The responsive replay: every scenario played start to finish at each width, so a recording shows the app
// actually working (or not) at that size, and the measurements below run at each new state it reaches. Both
// runners use this file: jev-run.js imports it, and the Claude runner reaches it through the helper bridge
// (init-page.cjs, page.__measure).

// No 1280: the functional run is already played at desktop width (human.js's VIDEO_SIZE), so with responsive
// design on it measures its own states there (jev-run.js --measure, report.js runner --measure) instead of a
// fourth replay repeating it.
export const WIDTHS = [320, 375, 768];
export const DESKTOP = 1280;
// The height every width is played at, screenshots and recordings alike. Tall enough for a phone-shaped frame.
export const HEIGHT = 800;

// Runs in the page (page.evaluate). Plain DOM, no closures over this module.
export function measurePage() {
  const d = document.documentElement, vw = d.clientWidth;
  // Web components draw their own controls inside shadow roots, which querySelectorAll doesn't enter. A 16px
  // remove button inside a tag component was invisible to this until it walked into them.
  const deep = (root) => [...root.querySelectorAll("*")].flatMap((e) => e.shadowRoot ? [e, ...deep(e.shadowRoot)] : [e]);
  const up = (e) => e.parentElement ?? e.getRootNode().host ?? null;
  const own = (e) => e.id ? `#${e.id}` : e.tagName.toLowerCase() + (e.classList[0] ? "." + e.classList[0] : "");
  const sel = (e) => { const h = e.getRootNode().host; return h ? `${sel(h)} ${own(e)}` : own(e); };
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden"; };
  // Content inside a scroller (a wide table in overflow-x: auto) is allowed to be wide.
  const scrolls = (e) => { for (let p = up(e); p && p !== document.body; p = up(p)) { if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return true; } return false; };
  // The pointer overlay and click ripples are the recording's, not the app's.
  const all = deep(document.body).filter((e) => shown(e) && !e.closest("x-pw-glass, [data-browser-test-ripple]"));
  const wide = all.filter((e) => e.getBoundingClientRect().right > vw + 1 && !scrolls(e));
  const outermost = wide.filter((e) => !wide.includes(up(e)));
  // Skip anything under 3px wide: that's a visually-hidden screen reader span, clipped on purpose.
  const clipped = all.filter((e) => e.getBoundingClientRect().width > 2 && e.scrollWidth > e.clientWidth + 1
    && /hidden|clip/.test(getComputedStyle(e).overflowX) && e.textContent.trim() && getComputedStyle(e).textOverflow !== "ellipsis");
  const targets = all.filter((e) => e.matches('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])'))
    .map((e) => [e, e.getBoundingClientRect()]).filter(([, r]) => r.width < 24 && r.height < 24);
  const meta = document.querySelector('meta[name="viewport"]')?.content ?? null;
  return {
    width: vw,
    url: location.href,
    overflow: d.scrollWidth > vw ? { content: d.scrollWidth, viewport: vw } : null,
    wide: outermost.slice(0, 5).map((e) => ({ target: sel(e), right: Math.round(e.getBoundingClientRect().right) })),
    clipped: clipped.slice(0, 5).map(sel),
    small_targets: targets.slice(0, 8).map(([e, r]) => ({ target: sel(e), w: Math.round(r.width), h: Math.round(r.height) })),
    viewport_meta: meta,
  };
}

// Measurements into findings, one per problem, in report.js's finding shape. The width is recorded with the
// finding, not written into its summary: one element overflowing at 320 and 375px groups into one finding, and the
// report lists the widths it was seen at.
export function measurementFindings(m, width) {
  const out = [];
  if (m.overflow) {
    const first = m.wide[0];
    out.push({ rule: "horizontal-overflow", impact: "serious", source: "measurement", target: first?.target ?? null,
      summary: `The page scrolls sideways: ${m.overflow.content}px of content in ${m.overflow.viewport}px`,
      detail: m.wide.map((w) => `${w.target} reaches ${w.right}px`).join("; ") || null });
  }
  // Below tablet width a missing viewport meta makes a phone zoom the page out to fit a desktop layout, which a
  // plain narrow window never shows. Read it here rather than emulating a phone mid-recording.
  if (width <= 480 && !/width\s*=\s*device-width/.test(m.viewport_meta ?? "")) {
    out.push({ rule: "viewport-zoomed-out", impact: "serious", source: "measurement", target: null,
      summary: `No viewport meta with width=device-width, so a phone zooms the page out and its text renders tiny`,
      detail: m.viewport_meta ? `viewport meta is "${m.viewport_meta}"` : "no viewport meta tag" });
  }
  if (width <= 375) {
    for (const t of m.small_targets) {
      out.push({ rule: "target-too-small", impact: "moderate", source: "measurement", target: t.target,
        summary: `A ${t.w}x${t.h}px control, under the 24px minimum (WCAG 2.5.8)`, wcag: "wcag258" });
    }
  }
  for (const c of m.clipped) {
    out.push({ rule: "content-clipped", impact: "moderate", source: "measurement", target: c,
      summary: `Text cut off with no ellipsis or other way to reach it` });
  }
  return out.map((f) => ({ ...f, url: m.url }));
}
