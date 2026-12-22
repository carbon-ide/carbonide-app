import type { HTMLAttributes, ReactElement } from 'react'
import { LoaderIcon } from './icons/Icon'

export type SpinnerSize = 'sm' | 'md' | 'lg'

const SIZE_PX: Record<SpinnerSize, 12 | 16 | 20> = {
  sm: 12,
  md: 16,
  lg: 20
}

export type SpinnerProps = HTMLAttributes<HTMLSpanElement> & {
  size?: SpinnerSize
  label?: string
}

export function Spinner({
  size = 'sm',
  label = 'Loading',
  className,
  ...rest
}: SpinnerProps): ReactElement {
  const classes = ['ui-spinner', `ui-spinner--${size}`, className].filter(Boolean).join(' ')

  return (
    <span className={classes} {...rest} role="status" aria-label={label}>
      <LoaderIcon size={SIZE_PX[size]} />
    </span>
  )
}
