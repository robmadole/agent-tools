export type ItemState = 'needs-you' | 'moving' | 'parked'

export type Item = {
  // Permanent: assigned by the board, never reused.
  n: number
  title: string
  state: ItemState
  // The worktree or session the work lives in.
  where?: string
  next?: string
  waitingOn?: string
  // For needs-you items: the decision, and why it's being asked.
  question?: string
  why?: string
  createdAt: number
  updatedAt: number
}

export type Board = { version: 1; next: number; items: Item[] }

// What this session is on the bridge, decided at session start from git.
//   bridge   main checkout on the default branch: first officer, or a visiting officer
//   away     a linked worktree: an away team
export type Role =
  | { kind: 'bridge'; repo: string; session: string; boardPath: string; configPath: string }
  | { kind: 'away'; repo: string; session: string; worktree: string; branch: string; configPath: string }

declare module 'claude-code' {
  interface PluginState {
    humanity: {
      role: Role | null
      board: Shaped<Board | null>
      selected: number | null
      isCompact: boolean
      // Set by `board` verb `mission`: this session is a visiting officer and never writes the board.
      mission: string | null
    }
  }
}
