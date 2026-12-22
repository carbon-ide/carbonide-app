import { useId, type InputHTMLAttributes, type ReactElement } from 'react'

export type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> & {
  label: string
}

export function Field({ label, id, className, disabled, ...rest }: FieldProps): ReactElement {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const classes = ['ui-field', className].filter(Boolean).join(' ')

  return (
    <label className={classes} htmlFor={inputId}>
      <span className="ui-field__label">{label}</span>
      <input id={inputId} className="ui-field__input" disabled={disabled} {...rest} />
    </label>
  )
}
