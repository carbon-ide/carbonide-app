import type { ReactElement } from 'react'
import type { AgentRunSnapshot } from '../../shared/ipc'
import { Button } from './ui'

/** The isolated edits of one agent run, with the choice to accept or discard them. */
export function RunReview({
  run,
  busy,
  onAction
}: {
  run: AgentRunSnapshot
  busy: boolean
  onAction: (action: 'stop' | 'accept' | 'discard') => void
}): ReactElement {
  const keptForBackups = run.settled === 'accepted' && run.backups.length > 0
  return (
    <section className="product-shell__run" aria-label="Agent run review">
      {run.warning ? (
        <p className="product-shell__run-warning" role="alert">
          {run.warning}
        </p>
      ) : null}
      <p className="product-shell__run-project">{run.projectRoot}</p>
      {keptForBackups && !run.copyLeft ? null : <p className="product-shell__run-copy">Isolated copy: {run.cwd}</p>}
      <p className="product-shell__run-copy">
        {keptForBackups
          ? run.copyLeft
            ? 'This run is finished. Dismissing this message removes the isolated copy and keeps the backups.'
            : 'This run is finished. Dismissing this message keeps the backups.'
          : run.settled
            ? 'This run is finished. Remove the isolated copy.'
            : run.status === 'running'
              ? 'This run is editing an isolated copy. The open project stays unchanged until you accept.'
              : run.acceptUnreadable
                ? 'This run cannot be accepted. The isolated edits stay here until you discard it.'
                : 'Review the isolated edits, then accept or discard.'}
      </p>
      {run.changes.length > 0 ? (
        <ul className="product-shell__run-files">
          {run.changes.map((change) => (
            <li key={change.path}>
              {change.kind} {change.path}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="product-shell__run-actions">
        {run.settled ? null : run.status === 'running' ? (
          <Button kind="secondary" size="small" disabled={busy} onClick={() => onAction('stop')}>
            Stop
          </Button>
        ) : run.acceptUnreadable ? null : (
          <Button kind="primary" size="small" disabled={busy} onClick={() => onAction('accept')}>
            Accept
          </Button>
        )}
        <Button
          kind={keptForBackups ? 'secondary' : 'danger'}
          size="small"
          disabled={busy}
          onClick={() => onAction('discard')}
        >
          {keptForBackups ? 'Dismiss' : run.settled ? 'Remove copy' : 'Discard'}
        </Button>
      </div>
    </section>
  )
}
