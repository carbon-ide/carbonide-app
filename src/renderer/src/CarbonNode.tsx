import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import type { ReactElement } from 'react'
import type { CardContent, CardMark } from './cardContent'
import { Badge, NodeCard } from './ui'

export type CarbonNodeData = {
  title: string
  kind?: string
  content: CardContent
  selected?: boolean
  onActivate?: () => void
}

export type CarbonFlowNode = Node<CarbonNodeData, 'carbon'>

const MARK_LABEL: Record<CardMark, string> = {
  stale: 'Brief out of date',
  missing: 'No brief'
}

function cardSlot({ text, code, mark }: CardContent): ReactElement | undefined {
  if (!text && !mark) {
    return undefined
  }
  return (
    <>
      {text ? (
        <span className={`graph-canvas__line graph-canvas__line--${code ? 'code' : 'text'}`}>{text}</span>
      ) : null}
      {/* The space keeps the words apart in the name that screen readers read. */}
      {text && mark ? ' ' : null}
      {mark ? <Badge tone={mark === 'stale' ? 'warning' : 'neutral'}>{MARK_LABEL[mark]}</Badge> : null}
    </>
  )
}

export function CarbonNode({ data, selected }: NodeProps<CarbonFlowNode>): ReactElement {
  return (
    <div className="graph-canvas__node" title={data.content.text}>
      <Handle
        type="target"
        position={Position.Left}
        className="graph-canvas__handle"
        isConnectable={false}
      />
      <NodeCard
        title={<span title={data.title}>{data.title}</span>}
        kind={data.kind}
        snippet={cardSlot(data.content)}
        selected={selected || data.selected}
        interactive
        onClick={(event) => {
          event.stopPropagation()
          data.onActivate?.()
        }}
      />
      <Handle
        type="source"
        position={Position.Right}
        className="graph-canvas__handle"
        isConnectable={false}
      />
    </div>
  )
}
