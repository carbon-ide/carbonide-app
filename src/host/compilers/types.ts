import type { Graph } from '../../shared/graph'
import type { SourceHashes } from '../graph/sourceHash'

export const DETECT_CODE = {
  missingPackageJson: 'missing-package-json',
  invalidPackageJson: 'invalid-package-json',
  notNext: 'not-next',
  noCompiler: 'no-compiler'
} as const

export type DetectCode = (typeof DETECT_CODE)[keyof typeof DETECT_CODE] | string

export type DetectResult =
  | { ok: true }
  | { ok: false; code: DetectCode; error: string }

export type LoadResult =
  | {
      ok: true
      graph: Graph
      unreadable: string[]
      /** Hashes the text this load read. It runs on request, so publishing the graph never waits for it. */
      hashes?: () => SourceHashes
    }
  | { ok: false; error: string; code?: DetectCode }

export interface GraphCompiler {
  id: string
  detect(root: string): Promise<DetectResult>
  load(root: string): Promise<LoadResult>
}
