import type { HTMLAttributes, ReactElement, ReactNode } from 'react'

export type KbdProps = HTMLAttributes<HTMLElement> & {
  children: ReactNode
}

export function Kbd({ children, className, ...rest }: KbdProps): ReactElement {
  const classes = ['ui-kbd', className].filter(Boolean).join(' ')

  return (
    <kbd className={classes} {...rest}>
      {children}
    </kbd>
  )
}
