import { expect, test } from 'claude-code/testing'

import type { Board } from '../types'
import { apply, compact, EMPTY, ordered, parse, record, serialize, STALL_MS, status } from '../hooks/board'
import { config, frontmatter } from '../hooks/config'

const T0 = 1_767_000_000_000

function ok(board: Board, input: Record<string, unknown>, now = T0) {
  const applied = apply(board, input, now)
  if ('error' in applied) throw new Error(applied.error)
  return applied
}

test('add numbers items and never reuses a number', () => {
  let { board } = ok(EMPTY, { verb: 'add', title: 'Refund browser tests' })
  board = ok(board, { verb: 'add', title: 'Late check-out fee' }).board
  board = ok(board, { verb: 'done', n: 2 }).board
  const added = ok(board, { verb: 'add', title: 'No-show charge' })

  expect(added.board.items.map(item => item.n)).toEqual([1, 3])
  expect(added.text).toBe('Added 3: No-show charge (moving)')
})

test('add needs a title and a known state', () => {
  expect(apply(EMPTY, { verb: 'add' }, T0)).toEqual({ error: 'add needs a title' })
  expect(apply(EMPTY, { verb: 'add', title: 'x', state: 'blocked' }, T0)).toEqual({
    error: 'state must be one of needs-you, moving, parked',
  })
})

test('update changes only the given fields, stamps updatedAt, and clears with an empty string', () => {
  const { board } = ok(EMPTY, { verb: 'add', title: 'Guest info step 3', where: 'guest-info-step-3', next: 'tests' })
  const updated = ok(board, { verb: 'update', n: 1, state: 'needs-you', question: 'Merge into main?', next: '' }, T0 + 5)
  const item = updated.board.items[0]

  expect(item?.state).toBe('needs-you')
  expect(item?.where).toBe('guest-info-step-3')
  expect(item?.question).toBe('Merge into main?')
  expect(item?.next).toBeUndefined()
  expect(item?.createdAt).toBe(T0)
  expect(item?.updatedAt).toBe(T0 + 5)
})

test('update and done refuse an item that is not on the board', () => {
  expect(apply(EMPTY, { verb: 'update', n: 9, title: 'x' }, T0)).toEqual({ error: 'No item 9 on the board' })
  expect(apply(EMPTY, { verb: 'done' }, T0)).toEqual({ error: "done needs n, the item's number" })
  const { board } = ok(EMPTY, { verb: 'add', title: 'x' })
  expect(apply(board, { verb: 'update', n: 1, title: '' }, T0)).toEqual({ error: 'title cannot be cleared' })
})

test('list leaves the board as it was', () => {
  const { board } = ok(EMPTY, { verb: 'add', title: 'x' })
  const listed = ok(board, { verb: 'list' })
  expect(listed.board).toBe(board)
  expect(listed.text).toBe('1  x  [moving]')
})

test('items order as needs you, moving, parked, then by number', () => {
  let { board } = ok(EMPTY, { verb: 'add', title: 'parked one', state: 'parked' })
  board = ok(board, { verb: 'add', title: 'moving one' }).board
  board = ok(board, { verb: 'add', title: 'ask', state: 'needs-you' }).board
  expect(ordered(board).map(item => item.n)).toEqual([3, 2, 1])
})

test('a moving item with no change past the stall time is stalled; a parked one never is', () => {
  let { board } = ok(EMPTY, { verb: 'add', title: 'moving' })
  board = ok(board, { verb: 'add', title: 'parked', state: 'parked' }).board
  const [moving, parked] = board.items
  if (!moving || !parked) throw new Error('two items')

  expect(status(moving, T0 + STALL_MS)).toBe('moving')
  expect(status(moving, T0 + STALL_MS + 1)).toBe('stalled')
  expect(status(parked, T0 + STALL_MS * 10)).toBe('parked')
  expect(compact(board, T0 + STALL_MS + 1)).toBe('1  moving  [stalled]\n2  parked  [parked]')
})

test('a record carries every field that is set, and nothing for those that are not', () => {
  const { board } = ok(EMPTY, { verb: 'add', title: 'No-show charge', where: 'no-show-date', next: 'write a failing test' })
  const item = board.items[0]
  if (!item) throw new Error('one item')
  const text = record(item, T0 + 41 * 60_000)

  expect(text).toContain('board item 1')
  expect(text).toContain('where: no-show-date')
  expect(text).toContain('next: write a failing test')
  expect(text).toContain('updated: 41m ago')
  expect(text.includes('waiting on')).toBe(false)
})

test('a board survives serialize and parse; anything else is refused', () => {
  const { board } = ok(EMPTY, { verb: 'add', title: 'x' })
  expect(parse(serialize(board))).toEqual(board)
  expect(() => parse('{"items": []}')).toThrow()
})

test('frontmatter reads flat keys, quotes and trailing comments', () => {
  const text = `---
session: "rv-bridge"   # who away teams message
defaultBranch: trunk
nested:
  ignored: yes
---

# prose`
  expect(frontmatter(text)).toEqual({ session: 'rv-bridge', defaultBranch: 'trunk' })
  expect(config(text)).toEqual({ session: 'rv-bridge', defaultBranch: 'trunk' })
  expect(config('no frontmatter')).toEqual({ session: undefined, defaultBranch: undefined })
})
