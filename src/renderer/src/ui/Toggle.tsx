import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react'

export type ToggleProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'children'> & {
  checked: boolean
  onCheckedChange?: (checked: boolean) => void
  children: ReactNode
}

export function Toggle({
  checked,
  onCheckedChange,
  className,
  disabled,
  children,
  onClick,
  ...rest
}: ToggleProps): ReactElement {
  const classes = ['ui-toggle', checked ? 'ui-toggle--on' : 'ui-toggle--off', className]
    .filter(Boolean)
    .join(' ')

  return (
    <button
      type="button"
      role="switch"
      className={classes}
      aria-checked={checked}
      disabled={disabled}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented && !disabled) {
          onCheckedChange?.(!checked)
        }
      }}
      {...rest}
    >
      <span className="ui-toggle__track" aria-hidden="true">
        <span className="ui-toggle__thumb" />
      </span>
      <span className="ui-toggle__label">{children}</span>
    </button>
  )
}
