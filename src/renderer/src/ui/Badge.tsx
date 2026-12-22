import type { HTMLAttributes, ReactElement, ReactNode } from 'react'

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type BadgeProps = HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone
  children: ReactNode
}

export function Badge({
  tone = 'neutral',
  className,
  children,
  ...rest
}: BadgeProps): ReactElement {
  const classes = ['ui-badge', `ui-badge--${tone}`, className].filter(Boolean).join(' ')

  return (
    <span className={classes} {...rest}>
      {children}
    </span>
  )
}
