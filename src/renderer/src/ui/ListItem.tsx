import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react'

export type ListItemProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & {
  title: ReactNode
  subtitle?: ReactNode
  meta?: ReactNode
  selected?: boolean
  hovered?: boolean
}

export function ListItem({
  title,
  subtitle,
  meta,
  selected = false,
  hovered = false,
  className,
  type = 'button',
  ...rest
}: ListItemProps): ReactElement {
  const classes = [
    'ui-list-item',
    selected ? 'ui-list-item--selected' : '',
    hovered ? 'ui-list-item--hovered' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <button type={type} className={classes} aria-pressed={selected} {...rest}>
      <span className="ui-list-item__content">
        <span className="ui-list-item__title">{title}</span>
        {subtitle ? <span className="ui-list-item__subtitle">{subtitle}</span> : null}
      </span>
      {meta ? <span className="ui-list-item__meta">{meta}</span> : null}
    </button>
  )
}
