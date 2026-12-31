import { expect, test } from 'claude-code/testing'

import type { Board, Role } from '../types'

const T0 = 1_767_000_000_000

const ROLE: Role = { kind: 'bridge', repo: 'rv-app', session: 'rv-app-bridge', boardPath: '/repo/.git/bridge/board.json', configPath: '/repo/.bridge.md' }

const BOARD: Board = {
  version: 1,
  next: 4,
  items: [
    { n: 1, title: 'Guest info step 3', state: 'needs-you', question: 'Merge into main?', why: 'Browser tests not run.', createdAt: T0, updatedAt: T0 },
    { n: 2, title: 'Refund browser tests', state: 'moving', where: 'refund-specs', next: 'partial refund', createdAt: T0, updatedAt: T0 },
    { n: 3, title: 'Check-in/out reconcile', state: 'parked', waitingOn: 'Stripe support', createdAt: T0, updatedAt: T0 },
  ],
}

const PANE = {
  plugin: 'humanity',
  component: 'Pane',
  requestId: 'bridge',
  props: {
    title: 'Bridge · rv-app',
    isFocused: false,
    bodyColumns: 64,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

// Seeds the mod's state the way an earlier session would have left it. The board atom names a
// shape, so its stored value carries the tag.
function seed(values: Record<string, unknown>) {
  return (_: unknown, e: { key: string }) => ({
    value: e.key in values ? { value: values[e.key], version: 1 } : { value: undefined, version: 0 },
  })
}

test('details view shows each section with its items', async ($, on) => {
  on('state.get', seed({ role: ROLE, board: { shape: 'board-1', value: BOARD }, isCompact: false, selected: null }))
  on('clock.now', () => ({ value: T0 + 9 * 60_000 }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /NEEDS YOU/ }))?.text).toBe('▲ NEEDS YOU')
  expect((await ui.find({ type: 'Text', text: /Merge into main/ }))?.text).toBe('Merge into main?')
  expect((await ui.find({ type: 'Text', text: /refund-specs/ }))?.text).toBe('refund-specs · next: partial refund · 9m ago')
  expect((await ui.find({ type: 'Text', text: /waiting on/ }))?.text).toBe('waiting on: Stripe support · 9m ago')
  await ui.unmount()
})

test('compact view is one line per item with its status', async ($, on) => {
  on('state.get', seed({ role: ROLE, board: { shape: 'board-1', value: BOARD }, isCompact: true, selected: null }))
  on('clock.now', () => ({ value: T0 }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /^needs you$/ }))?.text).toBe('needs you')
  expect((await ui.find({ type: 'Text', text: /^parked$/ }))?.text).toBe('parked')
  expect(await ui.find({ type: 'Text', text: /NEEDS YOU/ })).toBeUndefined()
  await ui.unmount()
})

test('a selected item shows its action buttons', async ($, on) => {
  on('state.get', seed({ role: ROLE, board: { shape: 'board-1', value: BOARD }, isCompact: true, selected: 2 }))
  on('clock.now', () => ({ value: T0 }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Button', key: 'explain' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'status' })).toBeDefined()
  await ui.unmount()
})

test('an empty board says so', async ($, on) => {
  on('state.get', seed({ role: ROLE, board: null, isCompact: false, selected: null }))
  on('clock.now', () => ({ value: T0 }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /Nothing on the board/ }))?.text).toBe('Nothing on the board yet.')
  await ui.unmount()
})
