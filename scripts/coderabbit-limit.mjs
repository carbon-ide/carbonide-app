import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const CODERABBIT_LOGINS = new Set(['coderabbitai', 'coderabbitai[bot]'])
const CODERABBIT_APP_SLUG = 'coderabbitai'
const MARKER_AUTHORS = new Set(['github-actions[bot]'])
const RATE_LIMIT_COMMENT = /review limit reached/i
const RATE_LIMIT_CHECK_TITLE = 'Review rate limited'
const FINISHED_CHECK_TITLES = new Set(['Finished', 'Review completed', 'Review approved'])
const PAUSED_CHECK_TITLE = 'Review paused'
const IN_PROGRESS_SUMMARY = /currently processing new changes/i
const IN_PROGRESS_MARKER = /review in progress by coderabbit/i
const PAUSED_HEADING = /(?:^|\n)[> \t]*(?:#+[ \t]*)?reviews paused\.?[ \t]*(?=\n|$)/i
const PAUSED_REPLY = /(?:^|\n)[> \t]*(?:#+[ \t]*)?reviews (?:have been |have |are )paused\b/i
const RESUMED_COMMENT = /(?:^|\n)[ \t]*reviews (?:have )?resumed\b/i
const RESUME_CHECKBOX = /\[[xX]\][^\n]*Resume reviews/
const MAX_FALLBACK_FAILURES = 2
const FALLBACK_FAILURE_WINDOW_MS = 60 * 60 * 1000
const RELAY_DISPATCH_LOGINS = new Set(['github-actions', 'github-actions[bot]'])
export const CODERABBIT_PAUSE_COMMENT = '@coderabbitai pause'
export const CODERABBIT_RESUME_COMMENT = '@coderabbitai resume'
const NON_LIMIT_CHECK_TITLES = new Set([
  PAUSED_CHECK_TITLE,
  'Review skipped',
  ...FINISHED_CHECK_TITLES
])

export function isCodeRabbitLogin(login) {
  return CODERABBIT_LOGINS.has(String(login ?? ''))
}

export function commentIndicatesRateLimit(body) {
  return RATE_LIMIT_COMMENT.test(String(body ?? ''))
}

export function checkIndicatesRateLimit(check) {
  const name = String(check?.name ?? '')
  const title = String(check?.title ?? check?.output?.title ?? '')
  const app = String(check?.app?.slug ?? '')
  if (name !== 'CodeRabbit') return false
  if (app !== CODERABBIT_APP_SLUG) return false
  if (NON_LIMIT_CHECK_TITLES.has(title)) return false
  return title === RATE_LIMIT_CHECK_TITLE
}

export function checkIndicatesFinishedReview(check, sha) {
  const head = String(sha ?? '')
  const name = String(check?.name ?? '')
  const title = String(check?.title ?? check?.output?.title ?? '')
  const app = String(check?.app?.slug ?? '')
  const status = String(check?.status ?? '')
  const conclusion = String(check?.conclusion ?? '')
  const checkHead = String(check?.head_sha ?? '')
  if (!head) return false
  if (name !== 'CodeRabbit') return false
  if (app !== CODERABBIT_APP_SLUG) return false
  if (status && status !== 'completed') return false
  if (conclusion && conclusion !== 'success') return false
  if (checkHead && checkHead !== head) return false
  return FINISHED_CHECK_TITLES.has(title)
}

export function flattenCheckRuns(pages) {
  if (!Array.isArray(pages)) {
    return Array.isArray(pages?.check_runs) ? pages.check_runs : []
  }
  return pages.flatMap((page) => {
    if (Array.isArray(page)) return page
    if (Array.isArray(page?.check_runs)) return page.check_runs
    return page ? [page] : []
  })
}

export function reviewIndicatesFinishedHead(review, sha) {
  const head = String(sha ?? '')
  if (!head) return false
  if (!isCodeRabbitLogin(review?.user?.login)) return false
  if (String(review?.state ?? '') === 'PENDING') return false
  if (String(review?.commit_id ?? '') !== head) return false
  // A thread reply is also stored as a review, with an empty body. That is
  // not a finished review of the commit.
  return String(review?.body ?? '').trim().length > 0
}

export function codeRabbitFinishedHead({ checks, reviews, sha }) {
  const head = String(sha ?? '')
  if (!head) return false
  if (flattenCheckRuns(checks).some((check) => checkIndicatesFinishedReview(check, head))) {
    return true
  }
  return flattenComments(reviews).some((review) => reviewIndicatesFinishedHead(review, head))
}

export function fallbackMarker(sha, baseSha) {
  return `<!-- claude-review-fallback:${sha}:${baseSha} -->`
}

export function fallbackFailureMarker(sha, baseSha) {
  return `<!-- claude-review-fallback-failed:${sha}:${baseSha} -->`
}

export function fallbackFailureCount(comments, sha, baseSha, now = Date.now()) {
  const head = String(sha ?? '')
  const base = String(baseSha ?? '')
  if (!head || !base) return 0
  const marker = fallbackFailureMarker(head, base)
  return flattenComments(comments).filter((comment) => {
    if (!MARKER_AUTHORS.has(String(comment?.user?.login ?? ''))) return false
    if (!String(comment?.body ?? '').includes(marker)) return false
    const created = Date.parse(comment?.created_at ?? '')
    if (!Number.isFinite(created)) return true
    return now - created <= FALLBACK_FAILURE_WINDOW_MS
  }).length
}

export function flattenComments(comments) {
  if (!Array.isArray(comments)) return []
  if (comments.length > 0 && Array.isArray(comments[0])) return comments.flat()
  return comments
}

export function alreadyReviewedHead(comments, sha, baseSha) {
  const head = String(sha ?? '')
  const base = String(baseSha ?? '')
  if (!head || !base) return false
  const marker = fallbackMarker(head, base)
  return flattenComments(comments).some(
    (comment) =>
      MARKER_AUTHORS.has(String(comment?.user?.login ?? '')) &&
      String(comment?.body ?? '').includes(marker)
  )
}

export function checkIndicatesPausedReview(check) {
  const name = String(check?.name ?? '')
  const title = String(check?.title ?? check?.output?.title ?? '')
  const app = String(check?.app?.slug ?? '')
  if (name !== 'CodeRabbit') return false
  if (app !== CODERABBIT_APP_SLUG) return false
  return title === PAUSED_CHECK_TITLE
}

export function commentIndicatesPausedReview(comment) {
  if (!isCodeRabbitLogin(comment?.user?.login)) return false
  const body = String(comment?.body ?? '')
  return PAUSED_HEADING.test(body) || PAUSED_REPLY.test(body)
}

function editIndicatesCheckboxResume(edit) {
  const login = edit?.login ?? edit?.user?.login ?? edit?.author?.login
  if (!isCodeRabbitLogin(login)) return false
  const summary =
    edit?.summary === true ||
    isCodeRabbitSummary({
      user: { login },
      body: edit?.commentBody ?? edit?.body ?? ''
    })
  if (!summary) return false
  return RESUME_CHECKBOX.test(String(edit?.diff ?? edit?.body ?? ''))
}

function laterPauseSignal(left, right) {
  const byTime = String(left?.time ?? '').localeCompare(String(right?.time ?? ''))
  if (byTime !== 0) return byTime > 0
  return Number(left?.id ?? 0) > Number(right?.id ?? 0)
}

function checkTime(check) {
  return String(check?.completed_at ?? check?.started_at ?? '')
}

export function latestCodeRabbitCheck(checks) {
  const runs = flattenCheckRuns(checks).filter(
    (check) =>
      String(check?.name ?? '') === 'CodeRabbit' &&
      String(check?.app?.slug ?? '') === CODERABBIT_APP_SLUG
  )
  if (runs.length === 0) return null
  return runs.sort((left, right) => {
    const byTime = checkTime(left).localeCompare(checkTime(right))
    if (byTime !== 0) return byTime
    return Number(left?.id ?? 0) - Number(right?.id ?? 0)
  }).at(-1)
}

export function latestCodeRabbitComment(comments) {
  const matches = flattenComments(comments).filter((comment) =>
    isCodeRabbitLogin(comment?.user?.login)
  )
  if (matches.length === 0) return null
  return matches.sort((left, right) => {
    const byTime = String(left?.updated_at ?? left?.created_at ?? '').localeCompare(
      String(right?.updated_at ?? right?.created_at ?? '')
    )
    if (byTime !== 0) return byTime
    return Number(left?.id ?? 0) - Number(right?.id ?? 0)
  }).at(-1)
}

function isCodeRabbitSummary(comment) {
  return (
    isCodeRabbitLogin(comment?.user?.login) &&
    String(comment?.body ?? '').includes('summarize by coderabbit')
  )
}

function pauseSignalTime(value) {
  return String(value ?? '')
}

function commandText(comment) {
  const match = String(comment?.body ?? '')
    .trim()
    .match(/^@coderabbitai\s+(pause|resume)\b/i)
  return match ? `@coderabbitai ${match[1].toLowerCase()}` : ''
}

function commentIndicatesInProgressReview(comment) {
  if (!isCodeRabbitLogin(comment?.user?.login)) return false
  const body = String(comment?.body ?? '')
  return IN_PROGRESS_SUMMARY.test(body) || IN_PROGRESS_MARKER.test(body)
}

function commentIndicatesResumedReview(comment) {
  if (!isCodeRabbitLogin(comment?.user?.login)) return false
  return RESUMED_COMMENT.test(String(comment?.body ?? ''))
}

const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write'])
const WORKFLOW_COMMAND_LOGINS = new Set(['github-actions', 'github-actions[bot]'])
const REVIEW_BOT_LOGINS = new Set([
  'coderabbitai',
  'coderabbitai[bot]',
  'github-actions',
  'github-actions[bot]',
  'claude',
  'claude[bot]',
  'cursor',
  'cursor[bot]'
])

export function hasWritePermission(permission) {
  return WRITE_PERMISSIONS.has(String(permission ?? ''))
}

export function isReviewBotLogin(login) {
  return REVIEW_BOT_LOGINS.has(String(login ?? ''))
}

export function isTrustedPauseAuthor(comment) {
  const login = String(comment?.user?.login ?? comment?.user ?? '')
  if (WORKFLOW_COMMAND_LOGINS.has(login)) return true
  // author_association is not enough: a repository admin can be reported as
  // CONTRIBUTOR when organization membership is private. The workflow copies
  // the collaborator permission onto the comment before this runs.
  return hasWritePermission(comment?.permission ?? comment?.author_permission)
}

export function annotateCommentPermissions(comments, permissionsByLogin) {
  const permissions = permissionsByLogin && typeof permissionsByLogin === 'object' ? permissionsByLogin : {}
  return flattenComments(comments).map((comment) => {
    const login = String(comment?.user?.login ?? comment?.user ?? '')
    const permission = permissions[login]
    return permission ? { ...comment, permission } : comment
  })
}

export function commentAuthorLogin(comment) {
  const user = comment?.user
  if (user && typeof user === 'object') return String(user.login ?? '')
  return String(user ?? '')
}

export function permissionLogins(...groups) {
  const logins = new Set()
  for (const group of groups) {
    for (const comment of flattenComments(Array.isArray(group) ? group : [])) {
      const login = commentAuthorLogin(comment)
      if (login) logins.add(login)
    }
  }
  return [...logins]
}

export function permissionLoginFile(logins) {
  const list = (Array.isArray(logins) ? logins : []).map((login) => String(login ?? '')).filter(Boolean)
  return list.length ? `${list.join('\n')}\n` : ''
}

function isPauseOrResumeCommand(comment) {
  if (isCodeRabbitLogin(comment?.user?.login)) return false
  if (!isTrustedPauseAuthor(comment)) return false
  const body = commandText(comment)
  return body === CODERABBIT_PAUSE_COMMENT || body === CODERABBIT_RESUME_COMMENT
}

export function latestTrustedPauseCommand(comments) {
  const matches = flattenComments(comments).filter((comment) => isPauseOrResumeCommand(comment))
  if (matches.length === 0) return null
  return matches.sort((left, right) => {
    const byTime = String(left?.created_at ?? left?.updated_at ?? '').localeCompare(
      String(right?.created_at ?? right?.updated_at ?? '')
    )
    if (byTime !== 0) return byTime
    return Number(left?.id ?? 0) - Number(right?.id ?? 0)
  }).at(-1)
}

function commentResumeBoundary(comment) {
  if (!isCodeRabbitLogin(comment?.user?.login)) return false
  if (commentIndicatesPausedReview(comment)) return false
  if (commentIndicatesRateLimit(comment?.body)) return false
  if (commentIndicatesInProgressReview(comment)) return false
  if (commentIndicatesResumedReview(comment)) return true
  return isCodeRabbitSummary(comment)
}

export function workflowOwnsPause(comments, edits = []) {
  // The workflow owns the pause only when every pause after the last resume
  // came from this workflow. A resume is a resume command, a ticked Resume
  // reviews box, a CodeRabbit reply that reviews resumed, or a later summary
  // that is no longer paused. A person pause after that stays in force.
  let boundary = null
  for (const edit of Array.isArray(edits) ? edits : []) {
    if (!editIndicatesCheckboxResume(edit)) continue
    const signal = {
      time: pauseSignalTime(edit?.editedAt ?? edit?.edited_at),
      id: Number(edit?.id ?? 0)
    }
    if (!boundary || laterPauseSignal(signal, boundary)) boundary = signal
  }
  for (const comment of flattenComments(comments)) {
    const resumeCommand =
      isPauseOrResumeCommand(comment) && commandText(comment) === CODERABBIT_RESUME_COMMENT
    if (!resumeCommand && !commentResumeBoundary(comment)) continue
    const signal = {
      time: pauseSignalTime(
        resumeCommand
          ? (comment?.created_at ?? comment?.updated_at)
          : (comment?.updated_at ?? comment?.created_at)
      ),
      id: Number(comment?.id ?? 0)
    }
    if (!boundary || laterPauseSignal(signal, boundary)) boundary = signal
  }
  const pauses = flattenComments(comments)
    .filter(
      (comment) =>
        isPauseOrResumeCommand(comment) && commandText(comment) === CODERABBIT_PAUSE_COMMENT
    )
    .filter((comment) => {
      if (!boundary) return true
      return laterPauseSignal(
        {
          time: pauseSignalTime(comment?.created_at ?? comment?.updated_at),
          id: Number(comment?.id ?? 0)
        },
        boundary
      )
    })
  if (pauses.length === 0) return false
  return pauses.every((comment) => WORKFLOW_COMMAND_LOGINS.has(String(comment?.user?.login ?? '')))
}

function latestPauseSignal(signals) {
  if (signals.length === 0) return null
  signals.sort((left, right) => {
    const byTime = left.time.localeCompare(right.time)
    if (byTime !== 0) return byTime
    return left.id - right.id
  })
  return signals.at(-1)
}

function collectPauseSignals({ checks, comments, edits }, includeCommands) {
  // Rate-limit notices hide an earlier pause. Pause and resume commands stay
  // in the conversation after CodeRabbit replaces its summary, so a later
  // resume command clears an old Review paused check. A finished check does
  // not clear a pause, because a one-off review can finish while the pull
  // request stays paused.
  const signals = []
  for (const check of flattenCheckRuns(checks)) {
    if (!checkIndicatesPausedReview(check)) continue
    signals.push({
      time: pauseSignalTime(check?.completed_at ?? check?.started_at),
      id: Number(check?.id ?? 0),
      paused: true,
      confirmed: true
    })
  }
  for (const comment of flattenComments(comments)) {
    if (includeCommands && isPauseOrResumeCommand(comment)) {
      signals.push({
        time: pauseSignalTime(comment?.created_at ?? comment?.updated_at),
        id: Number(comment?.id ?? 0),
        paused: commandText(comment) === CODERABBIT_PAUSE_COMMENT,
        confirmed: false
      })
      continue
    }
    if (commentIndicatesPausedReview(comment)) {
      signals.push({
        time: pauseSignalTime(comment?.updated_at ?? comment?.created_at),
        id: Number(comment?.id ?? 0),
        paused: true,
        confirmed: true
      })
      continue
    }
    if (commentIndicatesResumedReview(comment)) {
      signals.push({
        time: pauseSignalTime(comment?.updated_at ?? comment?.created_at),
        id: Number(comment?.id ?? 0),
        paused: false,
        confirmed: false
      })
      continue
    }
    if (!isCodeRabbitSummary(comment)) continue
    if (commentIndicatesRateLimit(comment?.body)) continue
    if (commentIndicatesInProgressReview(comment)) continue
    signals.push({
      time: pauseSignalTime(comment?.updated_at ?? comment?.created_at),
      id: Number(comment?.id ?? 0),
      paused: false,
      confirmed: false
    })
  }
  for (const edit of Array.isArray(edits) ? edits : []) {
    if (!editIndicatesCheckboxResume(edit)) continue
    signals.push({
      time: pauseSignalTime(edit?.editedAt ?? edit?.edited_at),
      id: Number(edit?.id ?? 0),
      paused: false,
      confirmed: false
    })
  }
  return latestPauseSignal(signals)
}

export function codeRabbitConfirmsPaused(input) {
  // Only CodeRabbit's own pause check or pause comment confirms the pause.
  // A pause command does not confirm itself, and a later resume command
  // keeps an older Review paused check from confirming a new pause.
  const latest = collectPauseSignals(input, true)
  return Boolean(latest?.paused && latest?.confirmed)
}

export function codeRabbitReviewsPaused(input) {
  return Boolean(collectPauseSignals(input, true)?.paused)
}

function latestResumeCommand(comments) {
  const matches = flattenComments(comments).filter(
    (comment) =>
      isPauseOrResumeCommand(comment) &&
      commandText(comment) === CODERABBIT_RESUME_COMMENT
  )
  if (matches.length === 0) return null
  return matches.sort((left, right) => {
    const byTime = String(left?.created_at ?? left?.updated_at ?? '').localeCompare(
      String(right?.created_at ?? right?.updated_at ?? '')
    )
    if (byTime !== 0) return byTime
    return Number(left?.id ?? 0) - Number(right?.id ?? 0)
  }).at(-1)
}

function signalIsAfter(time, id, command) {
  const commandTime = String(command?.created_at ?? command?.updated_at ?? '')
  const byTime = String(time ?? '').localeCompare(commandTime)
  if (byTime !== 0) return byTime > 0
  return Number(id ?? 0) > Number(command?.id ?? 0)
}

export function codeRabbitAcknowledgedResume(input) {
  // The resume command stays in the conversation and clears a stale pause
  // check for the next run. It does not prove CodeRabbit resumed. The resume
  // poll waits for a newer CodeRabbit check or comment. If CodeRabbit confirms
  // a pause after that command, a later rate-limit notice or finished review
  // does not clear the pause.
  const checks = input?.checks
  const comments = input?.comments
  const command = latestResumeCommand(comments)
  if (!command) return false
  if (codeRabbitConfirmsPaused({ checks, comments, edits: input?.edits })) return false
  const signals = []
  for (const check of flattenCheckRuns(checks)) {
    if (
      String(check?.name ?? '') !== 'CodeRabbit' ||
      String(check?.app?.slug ?? '') !== CODERABBIT_APP_SLUG
    ) {
      continue
    }
    const time = checkTime(check)
    if (!signalIsAfter(time, check?.id, command)) continue
    signals.push({
      time,
      id: Number(check?.id ?? 0),
      paused: checkIndicatesPausedReview(check)
    })
  }
  for (const comment of flattenComments(comments)) {
    if (!isCodeRabbitLogin(comment?.user?.login)) continue
    const time = String(comment?.updated_at ?? comment?.created_at ?? '')
    if (!signalIsAfter(time, comment?.id, command)) continue
    signals.push({
      time,
      id: Number(comment?.id ?? 0),
      paused: commentIndicatesPausedReview(comment)
    })
  }
  for (const edit of Array.isArray(input?.edits) ? input.edits : []) {
    if (!editIndicatesCheckboxResume(edit)) continue
    const time = String(edit?.editedAt ?? edit?.edited_at ?? '')
    if (!signalIsAfter(time, edit?.id, command)) continue
    signals.push({
      time,
      id: Number(edit?.id ?? 0),
      paused: false
    })
  }
  const latest = latestPauseSignal(signals)
  return Boolean(latest && !latest.paused)
}

export function checkIndicatesUnfinishedReview(check, sha) {
  const head = String(sha ?? '')
  const name = String(check?.name ?? '')
  const app = String(check?.app?.slug ?? '')
  const status = String(check?.status ?? '')
  const checkHead = String(check?.head_sha ?? '')
  if (!head) return false
  if (name !== 'CodeRabbit') return false
  if (app !== CODERABBIT_APP_SLUG) return false
  if (!status || status === 'completed') return false
  if (checkHead && checkHead !== head) return false
  return true
}

export function codeRabbitBusyHead({ checks, reviews, sha }) {
  const head = String(sha ?? '')
  if (!head) return { skip: false, reason: 'missing head sha' }
  if (codeRabbitFinishedHead({ checks, reviews, sha: head })) {
    return { skip: true, reason: `CodeRabbit already reviewed ${head}` }
  }
  if (flattenCheckRuns(checks).some((check) => checkIndicatesUnfinishedReview(check, head))) {
    return { skip: true, reason: `CodeRabbit is still reviewing ${head}` }
  }
  return { skip: false, reason: `CodeRabbit is not reviewing ${head}` }
}

export function reviewedHeadDecision({ issueComments, checks, reviews, sha, baseSha }) {
  const head = String(sha ?? '')
  const base = String(baseSha ?? '')
  if (!head) {
    return { skip: false, reason: 'missing head sha' }
  }
  if (!base) {
    return { skip: false, reason: 'missing base sha' }
  }
  const coderabbit = codeRabbitBusyHead({ checks, reviews, sha: head })
  if (coderabbit.skip) return coderabbit
  if (alreadyReviewedHead(issueComments, head, base)) {
    return { skip: true, reason: `Claude already reviewed ${head} against ${base}` }
  }
  if (fallbackFailureCount(issueComments, head, base) >= MAX_FALLBACK_FAILURES) {
    return {
      skip: true,
      reason: `Claude already failed to review ${head} against ${base} ${MAX_FALLBACK_FAILURES} times`
    }
  }
  return { skip: false, reason: `no completed Claude review for ${head} against ${base}` }
}

export function trimReviewThreads(comments) {
  return flattenComments(comments).map((comment) => ({
    id: comment?.id ?? null,
    in_reply_to_id: comment?.in_reply_to_id ?? null,
    user: comment?.user?.login ?? '',
    path: comment?.path ?? '',
    line: comment?.line ?? comment?.original_line ?? null,
    original_commit_id: comment?.original_commit_id ?? '',
    isResolved: Boolean(comment?.isResolved),
    body: comment?.body ?? '',
    created_at: comment?.created_at ?? comment?.createdAt ?? '',
    author_association: comment?.author_association ?? '',
    permission: comment?.permission ?? ''
  }))
}

export function exportReviewThreads(pages) {
  const responses = Array.isArray(pages) ? pages : [pages]
  const threads = responses.flatMap(
    (page) => page?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []
  )
  return threads.flatMap((thread) =>
    (thread?.comments?.nodes ?? []).map((comment) => ({
      id: comment?.databaseId ?? null,
      in_reply_to_id: comment?.replyTo?.databaseId ?? null,
      user: comment?.author?.login ?? '',
      path: comment?.path ?? thread?.path ?? '',
      line: comment?.line ?? comment?.originalLine ?? null,
      original_commit_id: comment?.originalCommit?.oid ?? '',
      isResolved: Boolean(thread?.isResolved),
      body: comment?.body ?? '',
      created_at: comment?.createdAt ?? comment?.created_at ?? '',
      author_association: comment?.authorAssociation ?? comment?.author_association ?? '',
      permission: comment?.permission ?? ''
    }))
  )
}

function skip(reason) {
  return { shouldRun: false, reason, prNumber: null, headSha: null }
}

function run(prNumber, headSha, reason) {
  return {
    shouldRun: true,
    reason,
    prNumber: Number(prNumber),
    headSha: headSha ? String(headSha) : null
  }
}

export function decideFallback({ eventName, payload }) {
  if (eventName === 'workflow_dispatch') {
    const sender = String(payload?.sender?.login ?? '')
    if (!RELAY_DISPATCH_LOGINS.has(sender)) {
      return skip('manual workflow dispatch does not start a Claude review')
    }
    const prNumber = Number(payload?.inputs?.pr_number)
    if (!Number.isInteger(prNumber) || prNumber < 1) {
      return skip('workflow_dispatch is missing a pull request number')
    }
    return run(prNumber, null, 'CodeRabbit rate-limit check relay')
  }

  if (eventName === 'issue_comment') {
    if (!payload?.issue?.pull_request) {
      return skip('comment is not on a pull request')
    }
    if (
      !isCodeRabbitLogin(payload?.comment?.user?.login) ||
      (payload?.action === 'edited' && !isCodeRabbitLogin(payload?.sender?.login))
    ) {
      return skip('comment is not from CodeRabbit')
    }
    if (!commentIndicatesRateLimit(payload?.comment?.body)) {
      return skip('comment is not a CodeRabbit review-limit signal')
    }
    return run(payload.issue.number, null, 'CodeRabbit review limit comment')
  }

  if (eventName === 'check_run') {
    const check = payload?.check_run
    if (!checkIndicatesRateLimit(check)) {
      return skip('check is not a CodeRabbit review-limit signal')
    }
    const prNumber = check?.pull_requests?.[0]?.number
    if (!prNumber) {
      return skip('rate-limit check is not attached to a pull request')
    }
    return run(prNumber, check.head_sha ?? null, 'CodeRabbit Review rate limited check')
  }

  return skip(`unsupported event ${eventName}`)
}

function writeOutputs(decision) {
  const path = process.env.GITHUB_OUTPUT
  if (!path) return
  appendFileSync(
    path,
    [
      `should_run=${decision.shouldRun ? 'true' : 'false'}`,
      `pr_number=${decision.prNumber ?? ''}`,
      `head_sha=${decision.headSha ?? ''}`,
      `reason=${decision.reason}`
    ].join('\n') + '\n'
  )
}

function writeDedupOutputs(decision) {
  const path = process.env.GITHUB_OUTPUT
  if (!path) return
  appendFileSync(
    path,
    [`skip=${decision.skip ? 'true' : 'false'}`, `reason=${decision.reason}`].join('\n') + '\n'
  )
}

function readComments(path) {
  if (!path) return []
  return flattenComments(JSON.parse(readFileSync(path, 'utf8')))
}

function readJson(path) {
  if (!path) return []
  return JSON.parse(readFileSync(path, 'utf8'))
}

function mainDedup() {
  const threadsPath = process.env.REVIEW_THREADS_PATH
  if (threadsPath) {
    const graphqlPath = process.env.REVIEW_THREAD_GRAPHQL_PATH
    const threads = graphqlPath
      ? exportReviewThreads(JSON.parse(readFileSync(graphqlPath, 'utf8')))
      : trimReviewThreads(readComments(process.env.REVIEW_COMMENTS_PATH))
    writeFileSync(threadsPath, JSON.stringify(threads))
  }
  const decision = reviewedHeadDecision({
    issueComments: readComments(process.env.ISSUE_COMMENTS_PATH),
    checks: readJson(process.env.CHECK_RUNS_PATH),
    reviews: readJson(process.env.PULL_REVIEWS_PATH),
    sha: process.env.HEAD_SHA,
    baseSha: process.env.BASE_SHA
  })
  console.log(decision.reason)
  writeDedupOutputs(decision)
}

export function readCommentEdits(path) {
  if (!path) return []
  const pages = JSON.parse(readFileSync(path, 'utf8'))
  const responses = Array.isArray(pages) ? pages : [pages]
  return responses.flatMap((page) => {
    const nodes = page?.data?.repository?.pullRequest?.comments?.nodes ?? []
    return nodes.flatMap((node, index) => {
      const login = String(node?.author?.login ?? node?.user?.login ?? '')
      const body = String(node?.body ?? '')
      return (node?.userContentEdits?.nodes ?? []).map((edit, editIndex) => ({
        id: index * 1000 + editIndex,
        editedAt: edit?.editedAt ?? '',
        diff: edit?.diff ?? '',
        login,
        body,
        summary: isCodeRabbitSummary({ user: { login }, body })
      }))
    })
  })
}

export function permissionFromGhResult({ status, stdout, stderr }) {
  if (status === 0) {
    return { ok: true, permission: String(stdout ?? '').trim() }
  }
  const text = `${stderr ?? ''}\n${stdout ?? ''}`
  if (/\b404\b/.test(text) || /not found/i.test(text)) {
    return { ok: true, permission: '' }
  }
  return { ok: false, permission: '' }
}

export function unreadablePauseCommandAuthors(comments, failedLogins) {
  const failed = new Set((Array.isArray(failedLogins) ? failedLogins : []).map((login) => String(login ?? '')).filter(Boolean))
  if (failed.size === 0) return []
  const authors = []
  for (const comment of flattenComments(comments)) {
    const login = commentAuthorLogin(comment)
    if (!login || !failed.has(login)) continue
    if (WORKFLOW_COMMAND_LOGINS.has(login) || isCodeRabbitLogin(login)) continue
    const body = commandText(comment)
    if (body !== CODERABBIT_PAUSE_COMMENT && body !== CODERABBIT_RESUME_COMMENT) continue
    if (!authors.includes(login)) authors.push(login)
  }
  return authors
}

function mainPaused(confirmOnly) {
  const input = {
    checks: readJson(process.env.CHECK_RUNS_PATH),
    comments: readComments(process.env.ISSUE_COMMENTS_PATH),
    edits: readCommentEdits(process.env.COMMENT_EDIT_GRAPHQL_PATH)
  }
  const paused = confirmOnly ? codeRabbitConfirmsPaused(input) : codeRabbitReviewsPaused(input)
  console.log(paused ? 'CodeRabbit reviews are paused' : 'CodeRabbit reviews are not paused')
  const path = process.env.GITHUB_OUTPUT
  if (path) {
    appendFileSync(path, `paused=${paused ? 'true' : 'false'}\n`)
  }
  process.exit(paused ? 0 : 1)
}

function mainResumeAcknowledged() {
  const acknowledged = codeRabbitAcknowledgedResume({
    checks: readJson(process.env.CHECK_RUNS_PATH),
    comments: readComments(process.env.ISSUE_COMMENTS_PATH),
    edits: readCommentEdits(process.env.COMMENT_EDIT_GRAPHQL_PATH)
  })
  console.log(
    acknowledged
      ? 'CodeRabbit acknowledged the resume'
      : 'CodeRabbit has not acknowledged the resume'
  )
  const path = process.env.GITHUB_OUTPUT
  if (path) {
    appendFileSync(path, `resumed=${acknowledged ? 'true' : 'false'}\n`)
  }
  process.exit(acknowledged ? 0 : 1)
}

function mainBusy() {
  const decision = codeRabbitBusyHead({
    checks: readJson(process.env.CHECK_RUNS_PATH),
    reviews: readJson(process.env.PULL_REVIEWS_PATH),
    sha: process.env.HEAD_SHA
  })
  console.log(decision.reason)
  writeDedupOutputs(decision)
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function lookupOnePermission(login) {
  let last = { ok: false, permission: '' }
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = spawnSync(
      'gh',
      ['api', `repos/${process.env.GITHUB_REPOSITORY}/collaborators/${login}/permission`, '--jq', '.permission'],
      { encoding: 'utf8' }
    )
    last = permissionFromGhResult({
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr
    })
    if (last.ok) return last
    if (attempt < 5) sleepMs(2000)
  }
  return last
}

function permissionCommentGroups() {
  const paths = String(process.env.PERMISSION_COMMENT_PATHS ?? '')
    .split(':')
    .map((path) => path.trim())
    .filter(Boolean)
  if (paths.length === 0) return null
  return paths.map((path) => JSON.parse(readFileSync(path, 'utf8')))
}

function mainLookupPermissions() {
  const commentGroups = permissionCommentGroups()
  const loginsPath = process.env.PERMISSION_LOGINS_PATH
  const permissionsPath = process.env.PERMISSIONS_PATH
  const failedPath = process.env.FAILED_LOGINS_PATH
  if ((!commentGroups && !loginsPath) || !permissionsPath || !failedPath) {
    console.error('PERMISSION_COMMENT_PATHS or PERMISSION_LOGINS_PATH, plus PERMISSIONS_PATH and FAILED_LOGINS_PATH, are required')
    process.exit(1)
  }
  if (!process.env.GITHUB_REPOSITORY) {
    console.error('GITHUB_REPOSITORY is required')
    process.exit(1)
  }
  const logins = commentGroups
    ? permissionLogins(...commentGroups)
    : readFileSync(loginsPath, 'utf8')
        .split('\n')
        .map((login) => login.trim())
        .filter(Boolean)
  if (loginsPath) writeFileSync(loginsPath, permissionLoginFile(logins))
  const permissions = {}
  const failed = []
  for (const login of logins) {
    const result = lookupOnePermission(login)
    if (!result.ok) {
      failed.push(login)
      continue
    }
    if (result.permission) permissions[login] = result.permission
  }
  writeFileSync(permissionsPath, JSON.stringify(permissions))
  writeFileSync(failedPath, JSON.stringify(failed))
  if (failed.length > 0) {
    console.error(`Could not read collaborator permission for: ${failed.join(', ')}`)
  }
}

function mainPauseAuthorsReadable() {
  const comments = readComments(process.env.ISSUE_COMMENTS_PATH)
  const failedPath = process.env.FAILED_LOGINS_PATH
  const failed = failedPath ? JSON.parse(readFileSync(failedPath, 'utf8')) : []
  const authors = unreadablePauseCommandAuthors(comments, failed)
  if (authors.length === 0) {
    console.log('pause command authors are readable')
    process.exit(0)
  }
  console.error(`Could not read the permission of pause command authors: ${authors.join(', ')}`)
  process.exit(1)
}

function mainAnnotatePermissions() {
  const commentsPath = process.env.COMMENTS_PATH
  const permissionsPath = process.env.PERMISSIONS_PATH
  if (!commentsPath || !permissionsPath) {
    console.error('COMMENTS_PATH and PERMISSIONS_PATH are required')
    process.exit(1)
  }
  const comments = JSON.parse(readFileSync(commentsPath, 'utf8'))
  const permissions = JSON.parse(readFileSync(permissionsPath, 'utf8'))
  writeFileSync(commentsPath, JSON.stringify(annotateCommentPermissions(comments, permissions)))
}

function mainExportThreads() {
  const threadsPath = process.env.REVIEW_THREADS_PATH
  if (!threadsPath) {
    console.error('REVIEW_THREADS_PATH is required')
    process.exit(1)
  }
  const graphqlPath = process.env.REVIEW_THREAD_GRAPHQL_PATH
  const threads = graphqlPath
    ? exportReviewThreads(JSON.parse(readFileSync(graphqlPath, 'utf8')))
    : trimReviewThreads(readComments(process.env.REVIEW_COMMENTS_PATH))
  writeFileSync(threadsPath, JSON.stringify(threads))
}

function main() {
  if (process.argv.includes('--export-threads')) {
    mainExportThreads()
    return
  }
  if (process.argv.includes('--annotate-permissions')) {
    mainAnnotatePermissions()
    return
  }
  if (process.argv.includes('--lookup-permissions')) {
    mainLookupPermissions()
    return
  }
  if (process.argv.includes('--pause-authors-readable')) {
    mainPauseAuthorsReadable()
    return
  }
  if (process.argv.includes('--dedup')) {
    mainDedup()
    return
  }
  if (process.argv.includes('--confirmed-paused')) {
    mainPaused(true)
    return
  }
  if (process.argv.includes('--paused')) {
    mainPaused(false)
    return
  }
  if (process.argv.includes('--busy')) {
    mainBusy()
    return
  }
  if (process.argv.includes('--resume-acknowledged')) {
    mainResumeAcknowledged()
    return
  }
  if (process.argv.includes('--owned-pause')) {
    const owned = workflowOwnsPause(
      readComments(process.env.ISSUE_COMMENTS_PATH),
      readCommentEdits(process.env.COMMENT_EDIT_GRAPHQL_PATH)
    )
    console.log(owned ? 'this workflow owns the pause' : 'this workflow does not own the pause')
    process.exit(owned ? 0 : 1)
  }
  if (process.argv.includes('--failure-count')) {
    const count = fallbackFailureCount(
      readComments(process.env.ISSUE_COMMENTS_PATH),
      process.env.HEAD_SHA,
      process.env.BASE_SHA
    )
    console.log(`failures=${count}`)
    return
  }

  const eventName = process.env.GITHUB_EVENT_NAME
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (!eventName || !eventPath) {
    console.error('GITHUB_EVENT_NAME and GITHUB_EVENT_PATH are required')
    process.exit(1)
  }

  const payload = JSON.parse(readFileSync(eventPath, 'utf8'))
  const decision = decideFallback({
    eventName,
    payload
  })

  console.log(decision.reason)
  writeOutputs(decision)
}

function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    // A copied helper can sit behind a symlink, as macOS temp folders do.
    // Comparing the unresolved path would skip main() and exit 0.
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (isDirectRun()) {
  main()
}
