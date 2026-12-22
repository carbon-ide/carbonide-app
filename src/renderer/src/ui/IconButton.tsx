import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react'

export type IconButtonVariant = 'ghost' | 'filled' | 'selected'

export type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  label: string
  variant?: IconButtonVariant
  children: ReactNode
}

export function IconButton({
  label,
  variant = 'ghost',
  className,
  type = 'button',
  children,
  ...rest
}: IconButtonProps): ReactElement {
  const classes = ['ui-icon-button', `ui-icon-button--${variant}`, className].filter(Boolean).join(' ')

  return (
    <button type={type} className={classes} aria-label={label} {...rest}>
      {children}
    </button>
  )
}
