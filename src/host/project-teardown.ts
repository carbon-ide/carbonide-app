export function outgoingProjectRoot(
  previousRoot: string | null,
  keptRoot: string | null
): string | null {
  if (!previousRoot || previousRoot === keptRoot) {
    return null
  }
  return previousRoot
}
