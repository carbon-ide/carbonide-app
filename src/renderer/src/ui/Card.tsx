import type { HTMLAttributes, KeyboardEvent, MouseEvent, ReactElement, ReactNode } from 'react'

export type CardProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
  title?: ReactNode
  meta?: ReactNode
  interactive?: boolean
  children?: ReactNode
}

export function Card({
  title,
  meta,
  interactive = false,
  className,
  children,
  onClick,
  onKeyDown,
  ...rest
}: CardProps): ReactElement {
  const classes = ['ui-card', interactive ? 'ui-card--interactive' : '', className]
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
      onClick={onClick}
      onKeyDown={handleKeyDown}
      {...rest}
    >
      {title ? <p className="ui-card__title">{title}</p> : null}
      {children ? <div className="ui-card__body">{children}</div> : null}
      {meta ? <p className="ui-card__meta">{meta}</p> : null}
    </div>
  )
}
