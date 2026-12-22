import type { HTMLAttributes, ReactElement, ReactNode } from 'react'

export type ToolbarProps = HTMLAttributes<HTMLDivElement> & {
  label?: string
  children: ReactNode
}

export function Toolbar({
  label = 'Toolbar',
  className,
  children,
  ...rest
}: ToolbarProps): ReactElement {
  const classes = ['ui-toolbar', className].filter(Boolean).join(' ')

  return (
    <div className={classes} role="toolbar" aria-label={label} {...rest}>
      {children}
    </div>
  )
}

export function ToolbarSeparator(): ReactElement {
  return <div className="ui-toolbar__separator" role="separator" aria-orientation="vertical" />
}
