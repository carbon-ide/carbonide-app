/** Runs before every change to the disk that goes through the mocked `node:fs`. It can edit files, or throw. */
export const disk: { before: ((path: string, operation: string) => void) | null } = { before: null }

const CHANGES = [
  'chmodSync',
  'copyFileSync',
  'fsyncSync',
  'mkdirSync',
  'renameSync',
  'rmSync',
  'rmdirSync',
  'symlinkSync',
  'unlinkSync',
  'writeFileSync'
] as const

/**
 * Use as `vi.mock('node:fs', async (original) => (await import('./disk.fixtures')).watchDisk(await original()))`.
 * This module must not import `node:fs`, or the mock and the test would each get their own `disk`.
 */
export function watchDisk(actual: object): object {
  const watched: Record<string, unknown> = { ...actual }
  for (const operation of CHANGES) {
    const change = watched[operation] as (...args: unknown[]) => unknown
    const target = ['copyFileSync', 'renameSync', 'symlinkSync'].includes(operation) ? 1 : 0
    watched[operation] = (...args: unknown[]): unknown => {
      const before = disk.before
      if (before) {
        // Changes that the hook itself makes do not count.
        disk.before = null
        try {
          before(String(args[target]), operation)
        } finally {
          disk.before = before
        }
      }
      return change(...args)
    }
  }
  return watched
}
