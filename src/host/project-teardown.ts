export function outgoingProjectRoot(
  previousRoot: string | null,
  keptRoot: string | null
): string | null {
  if (!previousRoot || previousRoot === keptRoot) {
    return null
  }
  return previousRoot
}

export function shouldStopSessionsOnWatchFault(
  failedRoot: string | null,
  pendingOpenRoot: string | null
): boolean {
  return Boolean(failedRoot) && pendingOpenRoot !== failedRoot
}
