import { useId, type InputHTMLAttributes, type ReactElement, type ReactNode } from 'react'
import { CheckIcon } from './icons/Icon'

export type CheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> & {
  children: ReactNode
}

export function Checkbox({
  id,
  className,
  children,
  checked,
  disabled,
  ...rest
}: CheckboxProps): ReactElement {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const classes = ['ui-checkbox', className].filter(Boolean).join(' ')

  return (
    <label className={classes} htmlFor={inputId}>
      <input
        id={inputId}
        className="ui-checkbox__input"
        type="checkbox"
        checked={checked}
        disabled={disabled}
        {...rest}
      />
      <span className="ui-checkbox__box" aria-hidden="true">
        <CheckIcon size={12} />
      </span>
      <span className="ui-checkbox__label">{children}</span>
    </label>
  )
}
