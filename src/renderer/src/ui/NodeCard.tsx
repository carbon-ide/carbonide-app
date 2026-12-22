import type { HTMLAttributes, KeyboardEvent, MouseEvent, ReactElement, ReactNode } from 'react'
import { flowRoleLabel, resolveFlowRole, type FlowRole } from './flowRole'

export type NodeCardProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
  title: ReactNode
  snippet?: ReactNode
  kind?: ReactNode
  role?: FlowRole | string
  selected?: boolean
  interactive?: boolean
}

export function NodeCard({
  title,
  snippet,
  kind,
  role = 'plain',
  selected = false,
  interactive = false,
  className,
  onClick,
  onKeyDown,
  ...rest
}: NodeCardProps): ReactElement {
  const resolved = resolveFlowRole(role)
  const plain = resolved === 'plain'
  const classes = [
    'ui-node-card',
    `ui-node-card--${resolved}`,
    selected ? 'ui-node-card--selected' : '',
    interactive ? 'ui-node-card--interactive' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    onKeyDown?.(event)
    if (!interactive || event.defaultPrevented) {
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onClick?.(event as unknown as MouseEvent<HTMLDivElement>)
    }
  }

  return (
    <div
      className={classes}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-pressed={interactive ? selected : undefined}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      {...rest}
    >
      <div className="ui-node-card__header">
        {plain && kind ? <span className="ui-node-card__kind">{kind}</span> : null}
        <span className="ui-node-card__title">{plain ? title : title || flowRoleLabel(resolved)}</span>
      </div>
      {snippet ? <p className="ui-node-card__snippet">{snippet}</p> : null}
    </div>
  )
}
