import type { ReactElement, ReactNode } from 'react'
import { ListItem } from './ListItem'

export type InspectorProperty = {
  label: string
  value: ReactNode
  mono?: boolean
}

export type InspectorChild = {
  id: string
  title: string
  meta?: string
}

export type InspectorProps = {
  eyebrow?: string
  title: string
  subtitle?: string
  properties?: InspectorProperty[]
  items?: InspectorChild[]
  selectedId?: string | null
  onSelectedChange?: (id: string) => void
  className?: string
  label?: string
}

export function Inspector({
  eyebrow = 'NODE',
  title,
  subtitle,
  properties = [],
  items = [],
  selectedId,
  onSelectedChange,
  className,
  label = 'Inspector'
}: InspectorProps): ReactElement {
  const classes = ['ui-inspector', className].filter(Boolean).join(' ')

  return (
    <aside className={classes} aria-label={label}>
      <header className="ui-inspector__header">
        {eyebrow ? <p className="ui-inspector__eyebrow">{eyebrow}</p> : null}
        <p className="ui-inspector__title">{title}</p>
        {subtitle ? <p className="ui-inspector__subtitle">{subtitle}</p> : null}
      </header>
      {properties.length > 0 ? (
        <>
          <div className="ui-inspector__sash" role="separator" />
          <dl className="ui-inspector__properties">
            {properties.map((property) => (
              <div key={property.label} className="ui-inspector__property">
                <dt className="ui-inspector__property-label">{property.label}</dt>
                <dd
                  className={[
                    'ui-inspector__property-value',
                    property.mono ? 'ui-inspector__property-value--mono' : ''
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {property.value}
                </dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}
      {items.length > 0 ? (
        <>
          <div className="ui-inspector__sash" role="separator" />
          <p className="ui-inspector__children-label">CHILDREN</p>
          <div className="ui-inspector__children">
            {items.map((item) => (
              <ListItem
                key={item.id}
                title={item.title}
                meta={item.meta}
                selected={selectedId === item.id}
                onClick={() => onSelectedChange?.(item.id)}
              />
            ))}
          </div>
        </>
      ) : null}
    </aside>
  )
}
