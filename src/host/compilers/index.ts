import { DETECT_CODE, type DetectResult, type GraphCompiler, type LoadResult } from './types'
import { nextCompiler } from './next/compiler'

export type { DetectResult, GraphCompiler, LoadResult }
export { DETECT_CODE }

export const COMPILERS: readonly GraphCompiler[] = [nextCompiler]

export async function detectProject(
  root: string,
  compilers: readonly GraphCompiler[] = COMPILERS
): Promise<DetectResult> {
  let lastFailure: Extract<DetectResult, { ok: false }> | null = null
  for (const compiler of compilers) {
    const detected = await compiler.detect(root)
    if (detected.ok) {
      return detected
    }
    lastFailure = detected
  }
  return (
    lastFailure ?? {
      ok: false,
      code: DETECT_CODE.noCompiler,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    }
  )
}

export async function loadCompiledProject(
  root: string,
  compilers: readonly GraphCompiler[] = COMPILERS
): Promise<LoadResult> {
  let lastFailure: Extract<DetectResult, { ok: false }> | null = null
  for (const compiler of compilers) {
    const detected = await compiler.detect(root)
    if (!detected.ok) {
      lastFailure = detected
      continue
    }
    return compiler.load(root)
  }
  const failure =
    lastFailure ??
    ({
      ok: false as const,
      code: DETECT_CODE.noCompiler,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    } satisfies Extract<DetectResult, { ok: false }>)
  return { ok: false, error: failure.error, code: failure.code }
}
