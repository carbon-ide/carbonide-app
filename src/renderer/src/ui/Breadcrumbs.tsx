import { Fragment, type ReactElement } from 'react'
import { CaretRightIcon } from './icons/Icon'

export type BreadcrumbItem = {
  id?: string
  label: string
  onSelect?: () => void
}

export type BreadcrumbsProps = {
  items: BreadcrumbItem[]
  label?: string
  className?: string
}

export function Breadcrumbs({
  items,
  label = 'Breadcrumb',
  className
}: BreadcrumbsProps): ReactElement {
  const classes = ['ui-breadcrumbs', className].filter(Boolean).join(' ')

  return (
    <nav className={classes} aria-label={label}>
      <ol className="ui-breadcrumbs__list">
        {items.map((item, index) => {
          const current = index === items.length - 1
          const key = item.id ?? `${item.label}-${index}`
          return (
            <Fragment key={key}>
              {index > 0 ? (
                <li className="ui-breadcrumbs__separator" aria-hidden="true">
                  <CaretRightIcon size={12} />
                </li>
              ) : null}
              <li className="ui-breadcrumbs__item">
                {current ? (
                  <span className="ui-breadcrumbs__current" aria-current="page">
                    {item.label}
                  </span>
                ) : item.onSelect ? (
                  <button type="button" className="ui-breadcrumbs__link" onClick={item.onSelect}>
                    {item.label}
                  </button>
                ) : (
                  <span className="ui-breadcrumbs__ancestor">{item.label}</span>
                )}
              </li>
            </Fragment>
          )
        })}
      </ol>
    </nav>
  )
}
