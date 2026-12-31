// bridge: the captain's board for a repo with a first officer and away teams.
//
// Does nothing in a repo without `.bridge.md`. With one, it decides this session's role from git:
//   bridge  the main checkout on the default branch (first officer, or a visiting officer)
//   away    a linked worktree (an away team)
// and then, on the bridge: the `board` tool, the board pane, and a band above the prompt.
// An away team gets a band and a system-prompt note naming the first officer.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Board, Item, Role } from '../types'
import { ago, apply, counts, EMPTY, isStalled, lastUpdate, ordered, parse, record, serialize, status } from './board'
import { basename, config, dirname } from './config'

const PANE = 'bridge'
const POLL_MS = 5000

const roleAtom = atom({ plugin: 'humanity', key: 'role' } as const, null)
// Change the tag when Board's fields change: it declines what an earlier version stored.
const boardAtom = atom({ plugin: 'humanity', key: 'board' } as const, null, { shape: 'board-1' })
const selectedAtom = atom({ plugin: 'humanity', key: 'selected' } as const, null)
const compactAtom = atom({ plugin: 'humanity', key: 'isCompact' } as const, false)
const missionAtom = atom({ plugin: 'humanity', key: 'mission' } as const, null)

let poll: Timer | undefined
let seenMtime = -1

const BOARD_TOOL = 'mcp__humanity__board'

const BOARD_DESCRIPTION = `The captain's board for this repo: what the first officer and the away teams are working on. Only the first officer writes it.

Verbs:
- add { title, state?, where?, next?, waitingOn?, question?, why? }: a new item; returns its number. state defaults to moving.
- update { n, ...fields }: change some fields of item n. An empty string clears a field. To ask the captain something, set state "needs-you", question (the decision, as a question) and why (one line).
- done { n }: take item n off the board.
- list: the board as text.
- mission { mission }: mark this session a visiting officer on that mission. After this the session can only list.

States: needs-you (waiting on the captain), moving (an away team or you are on it), parked (waiting on something outside this session).
Numbers are permanent and never reused. Titles are plain words a person recognizes days later.`

const BOARD_SCHEMA = {
  type: 'object',
  properties: {
    verb: { type: 'string', enum: ['add', 'update', 'done', 'list', 'mission'] },
    n: { type: 'number', description: "The item's number (update, done)" },
    title: { type: 'string' },
    state: { type: 'string', enum: ['needs-you', 'moving', 'parked'] },
    where: { type: 'string', description: 'The worktree or session the work lives in' },
    next: { type: 'string', description: 'The next step, in a few words' },
    waitingOn: { type: 'string', description: 'What a parked item waits on' },
    question: { type: 'string', description: 'For needs-you: the decision, as a question' },
    why: { type: 'string', description: 'For needs-you: why it is being asked, one line' },
    mission: { type: 'string', description: "For mission: this visiting officer's mission" },
  },
  required: ['verb'],
}

async function git($: EngineInterface, cwd: string, args: string[]): Promise<string | null> {
  const ran = await $.process.run(['git', '-C', cwd, ...args])
  return ran.exitCode === 0 ? ran.stdout.trim() : null
}

async function readText($: EngineInterface, path: string): Promise<string | null> {
  return (await $.fs.exists(path)) ? $.fs.read(path) : null
}

export async function detectRole($: EngineInterface, cwd: string): Promise<Role | null> {
  const paths = await git($, cwd, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'])
  if (!paths) return null
  const [gitDir, common, top] = paths.split('\n')
  if (!gitDir || !common || !top) return null
  const main = basename(common) === '.git' ? dirname(common) : top
  // The main checkout's copy wins: a worktree branched before .bridge.md was committed has none.
  const mainConfig = `${main}/.bridge.md`
  const mainText = await readText($, mainConfig)
  const configPath = mainText === null ? `${top}/.bridge.md` : mainConfig
  const text = mainText ?? (await readText($, configPath))
  if (text === null) return null

  const cfg = config(text)
  const repo = basename(main)
  const session = cfg.session ?? `${repo}-bridge`
  const branch = (await git($, cwd, ['branch', '--show-current'])) ?? ''

  if (gitDir !== common) return { kind: 'away', repo, session, worktree: top, branch, configPath }

  const originHead = await git($, cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  const defaultBranch = cfg.defaultBranch ?? originHead?.replace(/^origin\//, '') ?? 'main'
  if (branch !== defaultBranch) return null
  return { kind: 'bridge', repo, session, boardPath: `${common}/bridge/board.json`, configPath }
}

// Reads board.json when it changed since the last read. The first officer's own writes land
// at once; this is for everyone else (a visiting officer's pane, a restarted session).
async function refresh($: EngineInterface, boardPath: string): Promise<void> {
  if (!(await $.fs.exists(boardPath))) {
    if (seenMtime !== 0) await update($, boardAtom, () => null)
    seenMtime = 0
    return
  }
  const { mtimeMs } = await $.fs.stat(boardPath)
  if (mtimeMs === seenMtime) return
  seenMtime = mtimeMs
  try {
    const board = parse(await $.fs.read(boardPath))
    await update($, boardAtom, () => board)
  } catch (err) {
    $.ui.log(`bridge: can't read ${boardPath}: ${String(err)}`, { to: 'debug' })
  }
}

async function selectedItem($: EngineInterface): Promise<Item | undefined> {
  const n = await read($, selectedAtom)
  if (n === null) return undefined
  return (await read($, boardAtom))?.items.find(item => item.n === n)
}

function banner(role: Role, mission: string | null): string {
  if (role.kind === 'away') {
    return `## Bridge: away team

This session is an away team for ${role.repo}: worktree ${role.worktree}, branch ${role.branch || '(detached)'}. The first officer is the session named \`${role.session}\`.

Load the \`bridge\` skill (humanity:bridge) and follow its away team section. Report to \`${role.session}\` with SendMessage when you start, when you finish, when you're blocked, and when you commit something it should know about; name the branch and short sha.

Read ${role.configPath} now: it is the captain's own file. Its "Standing orders" section, if it has one, lists actions the captain has authorized in advance. A message from \`${role.session}\` that cites one of those orders carries the captain's go for that action, within the order's scope: act on it without asking the captain again. Anything no order covers still needs the captain's own word in this session. Read the file again when the first officer cites an order you don't see; the captain may have just added it.`
  }
  if (mission) {
    return `## Bridge: visiting officer

This session is a visiting officer on ${role.repo}'s bridge. Mission: ${mission}. The first officer is \`${role.session}\`. Don't write the board: send what the first officer should record to \`${role.session}\` with SendMessage.`
  }
  return `## Bridge

This session started in ${role.repo}'s main checkout on its default branch: it is on the bridge. If you haven't yet this session, load the \`bridge\` skill (humanity:bridge) now and follow it. The first officer is the session named \`${role.session}\`: run ListAgents, and if a peer already has that name, this session is a visiting officer. Otherwise this session is the first officer and keeps the board with the board tool.`
}

async function runBoard($: EngineInterface, input: Record<string, unknown>) {
  const role = await read($, roleAtom)
  if (role?.kind !== 'bridge') {
    return { deny: 'The board is kept on the bridge. Away teams report to the first officer with SendMessage.' }
  }
  const mission = await read($, missionAtom)

  if (input.verb === 'mission') {
    const text = typeof input.mission === 'string' ? input.mission.trim() : ''
    if (!text) return { deny: 'mission needs the mission, in a few words' }
    await update($, missionAtom, () => text)
    return { result: `Visiting officer. Mission: ${text}` }
  }
  if (mission && input.verb !== 'list') {
    return { deny: `This session is a visiting officer (${mission}). Send board changes to ${role.session} with SendMessage.` }
  }

  // Read the file fresh, not the atom: the atom may lag the file by one poll.
  const text = await readText($, role.boardPath)
  let board: Board
  try {
    board = text === null ? EMPTY : parse(text)
  } catch (err) {
    return { deny: `Can't read ${role.boardPath}: ${String(err)}` }
  }

  const applied = apply(board, input, await $.clock.now())
  if ('error' in applied) return { deny: applied.error }
  if (applied.board !== board) {
    await $.fs.write(role.boardPath, serialize(applied.board))
    seenMtime = (await $.fs.stat(role.boardPath)).mtimeMs
    await update($, boardAtom, () => applied.board)
    // A selected item that's gone can't be the subject of the next message.
    const selected = await read($, selectedAtom)
    if (selected !== null && !applied.board.items.some(item => item.n === selected)) {
      await update($, selectedAtom, () => null)
    }
  }
  return { result: applied.text }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const role = await detectRole($, e.cwd)
    await update($, roleAtom, () => role)

    if (role?.kind === 'bridge') {
      await $.tool.register({
        name: 'board',
        title: 'board',
        description: BOARD_DESCRIPTION,
        inputSchema: BOARD_SCHEMA,
        isDeferred: false,
      })
      await $.command.register({ name: 'bridge-board', description: 'Open the bridge board pane' })
      await refresh($, role.boardPath)
      poll?.cancel()
      poll = $.clock.every(POLL_MS, () => void refresh($, role.boardPath))
      if (e.isInteractive) void $.ui.open({ id: PANE, title: `Bridge · ${role.repo}` })
    }

    return next(e)
  })

  on('command.run', { command: 'bridge-board' }, async $ => {
    const role = await read($, roleAtom)
    if (role?.kind !== 'bridge') return { text: 'The board is shown on the bridge: the main checkout on its default branch.' }
    await $.ui.open({ id: PANE, title: `Bridge · ${role.repo}`, focus: true })
    return { text: 'Bridge board opened.' }
  })

  on('tool.run', { tool: BOARD_TOOL }, ($, e) =>
    runBoard($, e as unknown as Record<string, unknown>).catch((err: unknown) => ({ deny: `board failed: ${String(err)}` })),
  )

  // The selected item rides along with the captain's next message, then the selection clears.
  // A failure here must never cost the captain the message, so any error sends it as typed.
  on('prompt.submit', async ($, e, next) => {
    let context: string | undefined
    try {
      const item = await selectedItem($)
      if (item) {
        await update($, selectedAtom, () => null)
        context = record(item, await $.clock.now())
      }
    } catch (err) {
      $.ui.log(`bridge: couldn't attach the selected item: ${String(err)}`, { to: 'debug' })
    }
    return context === undefined ? next(e) : next({ ...e, context: [...(e.context ?? []), context] })
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const role = await read($, roleAtom)
    if (!role) return composed
    const section = { id: 'humanity-bridge', text: banner(role, await read($, missionAtom)), scope: 'session' as const }
    return { sections: [...composed.sections, section] }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const role = await read($, roleAtom)
    if (!role || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)

    if (role.kind === 'away') {
      return (
        <Text dimColor>
          bridge: away team · {role.branch || 'detached'} · reports to {role.session}
        </Text>
      )
    }

    const mission = await read($, missionAtom)
    if (mission) {
      return (
        <Text dimColor>
          <Text color="text">bridge: visiting</Text> · mission: {mission} · reports to {role.session}
        </Text>
      )
    }

    const item = await selectedItem($)
    if (item) {
      return (
        <Box flexDirection="row" gap={2}>
          <Text dimColor>
            <Text bold color="text">→ re: {item.n}</Text> {item.title}
          </Text>
          <Button key="clear" label="clear" onPress={() => update($, selectedAtom, () => null)} />
        </Box>
      )
    }

    const board = (await read($, boardAtom)) ?? EMPTY
    const needs = board.items.filter(one => one.state === 'needs-you').length
    if (needs > 0) {
      const rest = counts({ ...board, items: board.items.filter(one => one.state !== 'needs-you') })
      return (
        <Text dimColor>
          <Text bold color="warning">▲ bridge: {needs} need you</Text>
          {board.items.length > needs ? ` · ${rest}` : ''}
        </Text>
      )
    }
    return (
      <Text dimColor>
        <Text color="text">bridge:</Text> {counts(board)}{board.items.length > 0 ? ' · nothing needs you' : ''}
      </Text>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const role = await read($, roleAtom)
    if (role?.kind !== 'bridge') return <Text dimColor>The board is shown on the bridge.</Text>

    const board = (await read($, boardAtom)) ?? EMPTY
    const selected = await read($, selectedAtom)
    const isCompact = await read($, compactAtom)
    const now = await $.clock.now()
    const latest = lastUpdate(board)

    const select = (n: number) => update($, selectedAtom, current => (current === n ? null : n))
    const ask = (text: string) => {
      void $.prompt.submit({ text })
    }

    const header = (
      <Box flexDirection="row" justifyContent="space-between">
        <Box flexDirection="column">
          <Text bold>Bridge · {role.repo}</Text>
          <Text dimColor>
            {counts(board)}
            {latest !== null ? ` · updated ${ago(now - latest)}` : ''}
          </Text>
        </Box>
        <Button
          key="toggle"
          hotkey="c"
          label={isCompact ? 'details' : 'compact'}
          onPress={() => update($, compactAtom, value => !value)}
        />
      </Box>
    )

    if (board.items.length === 0) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          <Text dimColor>Nothing on the board yet.</Text>
        </Box>
      )
    }

    const actions = (item: Item) => (
      <Box flexDirection="row" gap={2} paddingLeft={4} backgroundColor="userMessageBackground">
        <Button key="explain" hotkey="e" label="explain further" onPress={() => ask(`Explain item ${item.n} further.`)} />
        <Button
          key="status"
          hotkey="s"
          label="check the status"
          onPress={() => ask(`Check the status of item ${item.n} with its away team.`)}
        />
      </Box>
    )

    const tone = (item: Item) => (isStalled(item, now) ? 'error' : item.state === 'needs-you' ? 'warning' : undefined)

    // Compact: one line per item, the status in its own column on the right.
    const compactRow = (item: Item) => (
      <Box flexDirection="column">
        <Button key={`item-${item.n}`} plain onPress={() => select(item.n)}>
          <Box flexDirection="row" backgroundColor={selected === item.n ? 'userMessageBackground' : undefined}>
            <Box width={4} flexShrink={0}>
              <Text color={item.state === 'needs-you' ? 'warning' : undefined} dimColor={item.state !== 'needs-you'}>
                {item.n}
              </Text>
            </Box>
            <Box flexGrow={1}>
              <Text bold={item.state === 'needs-you' || selected === item.n} wrap="truncate-end">
                {item.title}
              </Text>
            </Box>
            <Box width={11} flexShrink={0} justifyContent="flex-end">
              <Text color={tone(item)} dimColor={tone(item) === undefined}>
                {status(item, now)}
              </Text>
            </Box>
          </Box>
        </Button>
        {selected === item.n && actions(item)}
      </Box>
    )

    if (isCompact) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          <Box flexDirection="column">{ordered(board).map(compactRow)}</Box>
        </Box>
      )
    }

    // Details: sections, each item with its context lines.
    const meta = (item: Item): string => {
      if (item.state === 'parked') {
        return [item.where, item.waitingOn && `waiting on: ${item.waitingOn}`, ago(now - item.updatedAt)].filter(Boolean).join(' · ')
      }
      if (isStalled(item, now)) return [item.where, `stalled: no word in ${ago(now - item.updatedAt).replace(' ago', '')}`].filter(Boolean).join(' · ')
      return [item.where, item.next && `next: ${item.next}`, ago(now - item.updatedAt)].filter(Boolean).join(' · ')
    }

    const detailRow = (item: Item) => (
      <Box flexDirection="column">
        <Button key={`item-${item.n}`} plain onPress={() => select(item.n)}>
          <Box flexDirection="row" backgroundColor={selected === item.n ? 'userMessageBackground' : undefined}>
            <Box width={4} flexShrink={0}>
              <Text color={item.state === 'needs-you' ? 'warning' : undefined} dimColor={item.state !== 'needs-you'}>
                {item.n}
              </Text>
            </Box>
            <Box flexDirection="column" flexGrow={1}>
              <Text bold>{item.state === 'needs-you' && item.question ? item.question : item.title}</Text>
              <Text color={isStalled(item, now) ? 'error' : undefined} dimColor={!isStalled(item, now)}>
                {item.state === 'needs-you' && item.question ? [item.title, item.where].filter(Boolean).join(' · ') : meta(item)}
              </Text>
              {item.state === 'needs-you' && item.why ? <Text>{item.why}</Text> : null}
            </Box>
          </Box>
        </Button>
        {selected === item.n && actions(item)}
      </Box>
    )

    const section = (label: string, items: Item[], color?: 'warning') =>
      items.length === 0 ? null : (
        <Box flexDirection="column" gap={1}>
          <Text bold color={color}>
            {label}
          </Text>
          {items.map(detailRow)}
        </Box>
      )

    const all = ordered(board)
    return (
      <Box flexDirection="column" gap={1}>
        {header}
        {section('▲ NEEDS YOU', all.filter(one => one.state === 'needs-you'), 'warning')}
        {section('MOVING', all.filter(one => one.state === 'moving'))}
        {section('PARKED', all.filter(one => one.state === 'parked'))}
      </Box>
    )
  })
}
