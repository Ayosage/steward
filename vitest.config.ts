import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Agent worktrees live under .claude/; without this, vitest crawls into them and runs stale copies of the suite.
    exclude: [...configDefaults.exclude, '.claude/**'],
    // Each file that uses the database starts its own Postgres in its first test. That is all CPU, so cap how many start at once.
    maxWorkers: 6,
    minWorkers: 1,
    testTimeout: 15_000,
  },
})
