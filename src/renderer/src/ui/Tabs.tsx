import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode
} from 'react'

export type TabItem = {
  id: string
  label: string
  disabled?: boolean
  panel?: ReactNode
}

export type TabsProps = {
  items: TabItem[]
  value?: string
  defaultValue?: string
  onValueChange?: (id: string) => void
  label?: string
  className?: string
}

function firstEnabledId(items: TabItem[]): string | undefined {
  return items.find((item) => !item.disabled)?.id
}

export function Tabs({
  items,
  value,
  defaultValue,
  onValueChange,
  label = 'Tabs',
  className
}: TabsProps): ReactElement {
  const reactId = useId()
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [uncontrolled, setUncontrolled] = useState(defaultValue ?? firstEnabledId(items) ?? '')
  const selected = value ?? uncontrolled
  const selectedItem = items.find((item) => item.id === selected && !item.disabled)
  const classes = ['ui-tabs', className].filter(Boolean).join(' ')

  function select(id: string): void {
    const item = items.find((entry) => entry.id === id)
    if (!item || item.disabled || item.id === selected) {
      return
    }
    if (value === undefined) {
      setUncontrolled(id)
    }
    onValueChange?.(id)
  }

  function move(from: number, direction: 1 | -1): void {
    if (items.length === 0) {
      return
    }
    for (let step = 1; step <= items.length; step += 1) {
      const index = (from + direction * step + items.length * step) % items.length
      const item = items[index]
      if (item && !item.disabled) {
        select(item.id)
        tabRefs.current[index]?.focus()
        return
      }
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      move(index, 1)
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      move(index, -1)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      const first = items.findIndex((item) => !item.disabled)
      if (first >= 0 && items[first]) {
        select(items[first].id)
        tabRefs.current[first]?.focus()
      }
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      for (let indexFromEnd = items.length - 1; indexFromEnd >= 0; indexFromEnd -= 1) {
        const item = items[indexFromEnd]
        if (item && !item.disabled) {
          select(item.id)
          tabRefs.current[indexFromEnd]?.focus()
          return
        }
      }
    }
  }

  return (
    <div className={classes}>
      <div className="ui-tabs__list" role="tablist" aria-label={label}>
        {items.map((item, index) => {
          const isSelected = item.id === selected && !item.disabled
          const tabId = `${reactId}-tab-${item.id}`
          const panelId = `${reactId}-panel-${item.id}`
          return (
            <button
              key={item.id}
              ref={(node) => {
                tabRefs.current[index] = node
              }}
              type="button"
              role="tab"
              id={tabId}
              className={['ui-tab', isSelected ? 'ui-tab--selected' : ''].filter(Boolean).join(' ')}
              aria-selected={isSelected}
              aria-controls={item.panel ? panelId : undefined}
              disabled={item.disabled}
              tabIndex={isSelected ? 0 : -1}
              onClick={() => select(item.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              <span className="ui-tab__label">{item.label}</span>
              {isSelected ? <span className="ui-tab__underline" /> : null}
            </button>
          )
        })}
      </div>
      <div className="ui-tabs__rule" />
      {selectedItem?.panel ? (
        <div
          className="ui-tabs__panel"
          role="tabpanel"
          id={`${reactId}-panel-${selectedItem.id}`}
          aria-labelledby={`${reactId}-tab-${selectedItem.id}`}
        >
          {selectedItem.panel}
        </div>
      ) : null}
    </div>
  )
}
