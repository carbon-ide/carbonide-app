import type { HTMLAttributes, ReactElement, ReactNode } from 'react'
import { Button } from './Button'
import { CubeIcon } from './icons/Icon'

export type EmptyStateProps = HTMLAttributes<HTMLDivElement> & {
  title: string
  description?: string
  icon?: ReactNode
  actionLabel?: string
  onAction?: () => void
  action?: ReactNode
}

export function EmptyState({
  title,
  description,
  icon,
  actionLabel,
  onAction,
  action,
  className,
  ...rest
}: EmptyStateProps): ReactElement {
  const classes = ['ui-empty-state', className].filter(Boolean).join(' ')
  const illustration = icon ?? <CubeIcon size={20} />
  const cta =
    action ??
    (actionLabel ? (
      <Button onClick={onAction}>{actionLabel}</Button>
    ) : null)

  return (
    <div className={classes} {...rest}>
      <div className="ui-empty-state__icon">{illustration}</div>
      <p className="ui-empty-state__title">{title}</p>
      {description ? <p className="ui-empty-state__body">{description}</p> : null}
      {cta ? <div className="ui-empty-state__action">{cta}</div> : null}
    </div>
  )
}
