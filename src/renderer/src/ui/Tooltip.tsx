import {
  cloneElement,
  isValidElement,
  useId,
  useState,
  type FocusEvent,
  type ReactElement,
  type ReactNode
} from 'react'

export type TooltipLines = 'single' | 'multi'

export type TooltipProps = {
  content: ReactNode
  lines?: TooltipLines
  children?: ReactElement<{ 'aria-describedby'?: string }>
  open?: boolean
  className?: string
}

export function Tooltip({
  content,
  lines = 'single',
  children,
  open,
  className
}: TooltipProps): ReactElement {
  const tooltipId = useId()
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const specimen = children == null
  const visible = specimen || (open ?? (hovered || focused))
  const classes = [
    'ui-tooltip',
    `ui-tooltip--${lines}`,
    specimen ? 'ui-tooltip--specimen' : '',
    visible ? 'ui-tooltip--open' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  const bubble = visible ? (
    <span
      id={tooltipId}
      role="tooltip"
      className={['ui-tooltip__bubble', lines === 'multi' ? 'ui-tooltip__bubble--multi' : '']
        .filter(Boolean)
        .join(' ')}
    >
      {content}
    </span>
  ) : null

  if (specimen) {
    return (
      <span className={classes}>
        {bubble}
      </span>
    )
  }

  const trigger = isValidElement(children)
    ? cloneElement(children, {
        'aria-describedby': visible
          ? [children.props['aria-describedby'], tooltipId].filter(Boolean).join(' ')
          : children.props['aria-describedby']
      })
    : children

  return (
    <span
      className={classes}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event: FocusEvent<HTMLSpanElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocused(false)
        }
      }}
    >
      {trigger}
      {bubble}
    </span>
  )
}
