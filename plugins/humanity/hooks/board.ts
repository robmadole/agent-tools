// The captain's board: what the first officer and the away teams are working on.
// Pure logic, no `$`: register.tsx reads and writes the file, this decides what goes in it.
//
// Stored at <git common dir>/bridge/board.json, so every worktree of the repo sees one board
// and git never commits it. Only the first officer writes it, through the `board` tool.

import type { Board, Item, ItemState } from '../types'

export const STATES: readonly ItemState[] = ['needs-you', 'moving', 'parked']

// A moving item with no change for this long shows as stalled.
export const STALL_MS = 24 * 60 * 60 * 1000

export const EMPTY: Board = { version: 1, next: 1, items: [] }

// The fields a verb may set. `n`, `createdAt` and `updatedAt` belong to the board.
const FIELDS = ['title', 'state', 'where', 'next', 'waitingOn', 'question', 'why'] as const
type Field = (typeof FIELDS)[number]
export type ItemFields = Partial<Pick<Item, Field>>

export type BoardInput =
  | ({ verb: 'add' } & ItemFields)
  | ({ verb: 'update'; n: number } & ItemFields)
  | { verb: 'done'; n: number }
  | { verb: 'list' }

export type Applied = { board: Board; text: string } | { error: string }

export function parse(text: string): Board {
  const raw = JSON.parse(text) as Partial<Board>
  if (raw.version !== 1 || !Array.isArray(raw.items) || typeof raw.next !== 'number') {
    throw new Error('board.json is not a version 1 board')
  }
  return { version: 1, next: raw.next, items: raw.items }
}

export function serialize(board: Board): string {
  return `${JSON.stringify(board, null, 2)}\n`
}

function pick(input: Record<string, unknown>): ItemFields | string {
  const out: Record<string, unknown> = {}
  for (const key of FIELDS) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'string') return `${key} must be a string`
    if (key === 'state' && !STATES.includes(value as ItemState)) {
      return `state must be one of ${STATES.join(', ')}`
    }
    // An empty string clears an optional field.
    out[key] = value.trim()
  }
  return out as ItemFields
}

function clean(item: Item): Item {
  const out = { ...item }
  for (const key of FIELDS) {
    if (out[key] === '') delete out[key]
  }
  return out
}

export function apply(board: Board, input: Record<string, unknown>, now: number): Applied {
  const verb = input.verb
  if (verb === 'list') return { board, text: compact(board, now) }

  if (verb === 'add') {
    const fields = pick(input)
    if (typeof fields === 'string') return { error: fields }
    if (!fields.title) return { error: 'add needs a title' }
    const item = clean({
      ...fields,
      n: board.next,
      title: fields.title,
      state: fields.state ?? 'moving',
      createdAt: now,
      updatedAt: now,
    })
    const next = { ...board, next: board.next + 1, items: [...board.items, item] }
    return { board: next, text: `Added ${item.n}: ${item.title} (${item.state})` }
  }

  if (verb === 'update' || verb === 'done') {
    const n = input.n
    if (typeof n !== 'number') return { error: `${verb} needs n, the item's number` }
    const found = board.items.find(item => item.n === n)
    if (!found) return { error: `No item ${n} on the board` }

    if (verb === 'done') {
      const next = { ...board, items: board.items.filter(item => item.n !== n) }
      return { board: next, text: `Done ${n}: ${found.title}` }
    }

    const fields = pick(input)
    if (typeof fields === 'string') return { error: fields }
    if (fields.title === '') return { error: 'title cannot be cleared' }
    const item = clean({ ...found, ...fields, updatedAt: now })
    const next = { ...board, items: board.items.map(one => (one.n === n ? item : one)) }
    return { board: next, text: `Updated ${n}: ${item.title} (${item.state})` }
  }

  return { error: 'verb must be add, update, done or list' }
}

export function isStalled(item: Item, now: number): boolean {
  return item.state === 'moving' && now - item.updatedAt > STALL_MS
}

// Items in the order the pane shows them: needs you, moving, parked; oldest number first within each.
export function ordered(board: Board): Item[] {
  return [...board.items].sort(
    (a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || a.n - b.n,
  )
}

export function status(item: Item, now: number): string {
  if (isStalled(item, now)) return 'stalled'
  return item.state === 'needs-you' ? 'needs you' : item.state
}

export function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

export function counts(board: Board): string {
  const of = (state: ItemState) => board.items.filter(item => item.state === state).length
  const parts = [
    of('needs-you') > 0 ? `${of('needs-you')} need you` : '',
    of('moving') > 0 ? `${of('moving')} moving` : '',
    of('parked') > 0 ? `${of('parked')} parked` : '',
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : 'nothing on the board'
}

export function lastUpdate(board: Board): number | null {
  return board.items.reduce<number | null>(
    (latest, item) => (latest === null || item.updatedAt > latest ? item.updatedAt : latest),
    null,
  )
}

// The board as text, for `list` and for the first officer reading it back.
export function compact(board: Board, now: number): string {
  if (board.items.length === 0) return 'The board is empty.'
  return ordered(board)
    .map(item => `${item.n}  ${item.title}  [${status(item, now)}]`)
    .join('\n')
}

// One item in full, attached to the captain's next message when it's selected.
export function record(item: Item, now: number): string {
  const lines = [
    `The captain selected board item ${item.n} on the bridge pane; this message is about it.`,
    `title: ${item.title}`,
    `status: ${status(item, now)}`,
    item.where && `where: ${item.where}`,
    item.next && `next: ${item.next}`,
    item.waitingOn && `waiting on: ${item.waitingOn}`,
    item.question && `question: ${item.question}`,
    item.why && `why: ${item.why}`,
    `updated: ${ago(now - item.updatedAt)}`,
  ]
  return lines.filter(Boolean).join('\n')
}
