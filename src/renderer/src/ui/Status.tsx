import type { HTMLAttributes, ReactElement, ReactNode } from 'react'
import {
  CheckCircleIcon,
  CircleIcon,
  SpinnerGapIcon,
  WarningCircleIcon,
  XCircleIcon
} from './icons/Icon'

export type StatusKind = 'idle' | 'ready' | 'running' | 'warning' | 'error'

const DEFAULT_LABEL: Record<StatusKind, string> = {
  idle: 'Idle',
  ready: 'Ready · synced',
  running: 'Running',
  warning: 'Needs attention',
  error: 'Failed'
}

function StatusIcon({ kind }: { kind: StatusKind }): ReactElement {
  switch (kind) {
    case 'ready':
      return <CheckCircleIcon size={12} />
    case 'running':
      return <SpinnerGapIcon size={12} />
    case 'warning':
      return <WarningCircleIcon size={12} />
    case 'error':
      return <XCircleIcon size={12} />
    default:
      return <CircleIcon size={12} />
  }
}

export type StatusProps = HTMLAttributes<HTMLSpanElement> & {
  kind?: StatusKind
  children?: ReactNode
}

export function Status({
  kind = 'idle',
  className,
  children,
  ...rest
}: StatusProps): ReactElement {
  const classes = ['ui-status', `ui-status--${kind}`, className].filter(Boolean).join(' ')
  const label = children ?? DEFAULT_LABEL[kind]

  return (
    <span className={classes} role="status" {...rest}>
      <span className="ui-status__icon" aria-hidden="true">
        <StatusIcon kind={kind} />
      </span>
      <span className="ui-status__label">{label}</span>
    </span>
  )
}
