import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react'

export type ButtonKind = 'primary' | 'secondary' | 'ghost' | 'danger' | 'success'
export type ButtonSize = 'default' | 'small'

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  kind?: ButtonKind
  size?: ButtonSize
  children: ReactNode
}

export function Button({
  kind = 'primary',
  size = 'default',
  className,
  type = 'button',
  children,
  ...rest
}: ButtonProps): ReactElement {
  const classes = ['ui-button', `ui-button--${kind}`, `ui-button--${size}`, className]
    .filter(Boolean)
    .join(' ')

  return (
    <button type={type} className={classes} {...rest}>
      {children}
    </button>
  )
}
