import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import type { ReactElement } from 'react'
import { NodeCard } from './ui'

export type CarbonNodeData = {
  title: string
  kind?: string
  snippet?: string
  selected?: boolean
  onActivate?: () => void
}

export type CarbonFlowNode = Node<CarbonNodeData, 'carbon'>

export function CarbonNode({ data, selected }: NodeProps<CarbonFlowNode>): ReactElement {
  return (
    <div className="graph-canvas__node">
      <Handle
        type="target"
        position={Position.Left}
        className="graph-canvas__handle"
        isConnectable={false}
      />
      <NodeCard
        title={data.title}
        kind={data.kind}
        snippet={data.snippet}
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
