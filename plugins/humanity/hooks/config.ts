// `.bridge.md`: YAML frontmatter the mod reads, prose the skill reads.
//
// The mod runs without Node or Bun, so it reads only flat `key: value` lines from the frontmatter
// (session, defaultBranch). Nested YAML is left for the skill, which Claude reads whole.

export type BridgeConfig = { session?: string; defaultBranch?: string }

export function frontmatter(text: string): Record<string, string> {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!block) return {}
  const out: Record<string, string> = {}
  for (const line of (block[1] ?? '').split(/\r?\n/)) {
    const m = /^([A-Za-z][\w-]*):[ \t]*(.*?)[ \t]*$/.exec(line)
    const key = m?.[1]
    let value = m?.[2]?.replace(/[ \t]+#.*$/, '')
    if (!key || !value) continue
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
    out[key] = value
  }
  return out
}

export function config(text: string): BridgeConfig {
  const fm = frontmatter(text)
  return { session: fm.session || undefined, defaultBranch: fm.defaultBranch || undefined }
}

export function basename(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() ?? path
}

export function dirname(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(0, trimmed.lastIndexOf('/')) || '/'
}
