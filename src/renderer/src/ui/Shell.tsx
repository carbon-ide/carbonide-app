import type { HTMLAttributes, ReactElement, ReactNode } from 'react'

export type ShellProps = HTMLAttributes<HTMLDivElement> & {
  title?: ReactNode
  top?: ReactNode
  left?: ReactNode
  center?: ReactNode
  right?: ReactNode
  bottom?: ReactNode
}

function Sash({ axis }: { axis: 'horizontal' | 'vertical' }): ReactElement {
  return (
    <div
      className={`ui-shell__sash ui-shell__sash--${axis}`}
      role="separator"
      aria-orientation={axis}
    />
  )
}

export function Shell({
  title,
  top,
  left,
  center,
  right,
  bottom,
  className,
  ...rest
}: ShellProps): ReactElement {
  const classes = ['ui-shell', className].filter(Boolean).join(' ')
  const topContent = top ?? (title ? <p className="ui-shell__title">{title}</p> : null)
  const showMid = Boolean(left || center || right)

  return (
    <div className={classes} {...rest}>
      {topContent ? <div className="ui-shell__top">{topContent}</div> : null}
      {topContent && (showMid || bottom) ? <Sash axis="horizontal" /> : null}
      {showMid ? (
        <div className="ui-shell__mid">
          {left ? <div className="ui-shell__left">{left}</div> : null}
          {left && (center || right) ? <Sash axis="vertical" /> : null}
          {center ? <div className="ui-shell__center">{center}</div> : null}
          {center && right ? <Sash axis="vertical" /> : null}
          {right ? <div className="ui-shell__right">{right}</div> : null}
        </div>
      ) : null}
      {bottom ? (
        <>
          {showMid || topContent ? <Sash axis="horizontal" /> : null}
          <div className="ui-shell__bottom">{bottom}</div>
        </>
      ) : null}
    </div>
  )
}
