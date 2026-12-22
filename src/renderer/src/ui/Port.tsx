import type { ButtonHTMLAttributes, ReactElement } from 'react'

export type PortProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  connected?: boolean
  label?: string
}

export function Port({
  connected = false,
  label,
  className,
  type = 'button',
  ...rest
}: PortProps): ReactElement {
  const classes = ['ui-port', connected ? 'ui-port--connected' : 'ui-port--open', className]
    .filter(Boolean)
    .join(' ')

  return (
    <button
      type={type}
      className={classes}
      aria-label={label ?? (connected ? 'Connected port' : 'Open port')}
      aria-pressed={connected}
      {...rest}
    >
      <svg
        className="ui-port__glyph"
        width={14}
        height={14}
        viewBox="0 0 14 14"
        aria-hidden="true"
        focusable="false"
      >
        <circle className="ui-port__ring" cx="7" cy="7" r="5" />
        {connected ? <circle className="ui-port__dot" cx="7" cy="7" r="3" /> : null}
      </svg>
    </button>
  )
}
