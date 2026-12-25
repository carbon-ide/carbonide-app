import type { BriefSnapshot } from '../../shared/ipc'
import type { Scene } from './scene'

export type CardMark = 'stale' | 'missing'

export type CardContent = {
  text?: string
  /** Whether `text` is code and not a sentence. */
  code: boolean
  mark?: CardMark
}

/** Reads the content of cards. Without briefs, cards show what the graph has. */
export function cardContent(scene: Scene, briefs: BriefSnapshot | null): (id: string) => CardContent {
  const marks = new Set(briefs?.marks)
  return (id) => {
    const brief = briefs?.briefs[id]
    const mark = brief && brief.status !== 'current' && marks.has(id) ? brief.status : undefined
    const node = scene.node(id)
    const sentence = brief?.line || node?.doc
    if (sentence) {
      return { text: sentence, code: false, mark }
    }
    const group = scene.groupInfo(id)
    const text = group
      ? `${group.leafCount} ${group.leafCount === 1 ? 'item' : 'items'}`
      : node?.snippet || node?.badges.join(' · ') || undefined
    return { text, code: true, mark }
  }
}

export function sameContent(left: CardContent, right: CardContent): boolean {
  return left.text === right.text && left.code === right.code && left.mark === right.mark
}
