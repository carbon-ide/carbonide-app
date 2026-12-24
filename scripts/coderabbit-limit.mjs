import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const CODERABBIT_LOGINS = new Set(['coderabbitai', 'coderabbitai[bot]'])
const CODERABBIT_APP_SLUG = 'coderabbitai'
const MARKER_AUTHORS = new Set(['github-actions[bot]'])
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write'])
const IN_PROGRESS_SUMMARY = /currently processing new changes/i
const IN_PROGRESS_MARKER = /review in progress by coderabbit/i
const RESUME_CHECKBOX = /\[[xX]\][^\n]*Resume reviews/
const FULL_SHA = /^[0-9a-f]{40}$/
const FINISHED_MARKER = /<!-- claude-review-fallback:([0-9a-f]{40}):([0-9a-f]{40}) -->/
const MAX_FALLBACK_FAILURES = 2
const FALLBACK_FAILURE_WINDOW_MS = 60 * 60 * 1000
const RATE_LIMIT_COMMENT = /review limit reached/i
const RATE_LIMIT_CHECK_TITLE = 'Review rate limited'
const FINISHED_CHECK_TITLES = new Set(['Finished', 'Review completed', 'Review approved'])
const PAUSED_CHECK_TITLE = 'Review paused'
const PAUSED_COMMENT = /^[> \t]*(?:#+[ \t]*)?reviews paused\.?[ \t]*$/im
const RESUMED_COMMENT = /^[ \t]*reviews (?:have )?resumed\b/im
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
  // A thread reply is also a COMMENTED review on the current head, and GitHub
  // stores it with an empty body. A finished CodeRabbit review has a body.
  if (!String(review?.body ?? '').trim()) return false
  return String(review?.commit_id ?? '') === head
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
  return PAUSED_COMMENT.test(String(comment?.body ?? ''))
}

export function commentIndicatesResumedReview(comment) {
  if (!isCodeRabbitLogin(comment?.user?.login)) return false
  return RESUMED_COMMENT.test(String(comment?.body ?? ''))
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

function isWorkflowLogin(login) {
  return MARKER_AUTHORS.has(String(login ?? ''))
}

function isTrustedCommandAuthor(comment) {
  const login = String(comment?.user?.login ?? '')
  if (isCodeRabbitLogin(login)) return false
  if (isWorkflowLogin(login)) return true
  // author_association does not show write access. A past contributor has none,
  // and an admin with private membership can also show as CONTRIBUTOR. The
  // --command-permissions step adds the permission GitHub reports.
  return WRITE_PERMISSIONS.has(String(comment?.permission ?? ''))
}

export function withCommandPermissions(comments, lookup) {
  // Look up only people who wrote a pause or resume command. Drop any
  // permission already on a comment, so only this lookup can grant one.
  const known = new Map()
  return flattenComments(comments).map((comment) => {
    const { permission: _ignored, ...rest } = comment ?? {}
    const login = String(rest.user?.login ?? '')
    if (!login || !commandText(rest) || isWorkflowLogin(login) || isCodeRabbitLogin(login)) {
      return rest
    }
    if (!known.has(login)) known.set(login, lookup(login))
    return { ...rest, permission: known.get(login) }
  })
}

export function earlierReviewedHeads({ comments, reviews, events, sha }) {
  // Newest first. Only the workflow's finished marker and a finished CodeRabbit
  // review count. A review from before the pull request moved to another base
  // branch did not see everything the pull request now contains. A marker also
  // names the base it used, because a review can finish after such a move.
  const head = String(sha ?? '')
  const moved = flattenComments(events)
    .filter((event) =>
      ['base_ref_changed', 'automatic_base_change_succeeded'].includes(String(event?.event ?? ''))
    )
    .map((event) => String(event?.created_at ?? ''))
    .sort()
    .at(-1)
  const found = []
  for (const comment of flattenComments(comments)) {
    if (!isWorkflowLogin(comment?.user?.login)) continue
    const match = String(comment?.body ?? '').match(FINISHED_MARKER)
    if (match) found.push({ sha: match[1], base: match[2], time: String(comment?.created_at ?? '') })
  }
  for (const review of flattenComments(reviews)) {
    const reviewed = String(review?.commit_id ?? '')
    if (!FULL_SHA.test(reviewed) || !reviewIndicatesFinishedHead(review, reviewed)) continue
    found.push({ sha: reviewed, base: '', time: String(review?.submitted_at ?? '') })
  }
  const usable = found
    .filter((entry) => entry.time && (!moved || entry.time > moved))
    .sort((left, right) => right.time.localeCompare(left.time))
  // The same head is reviewed again only when its base changed, so all of it counts.
  if (usable.some((entry) => entry.sha === head)) return []
  return usable.map((entry) => ({ sha: entry.sha, base: entry.base }))
}

function isPauseOrResumeCommand(comment) {
  if (!isTrustedCommandAuthor(comment)) return false
  const body = commandText(comment)
  return body === CODERABBIT_PAUSE_COMMENT || body === CODERABBIT_RESUME_COMMENT
}

function commentIndicatesInProgressReview(comment) {
  if (!isCodeRabbitLogin(comment?.user?.login)) return false
  const body = String(comment?.body ?? '')
  return IN_PROGRESS_SUMMARY.test(body) || IN_PROGRESS_MARKER.test(body)
}

function editIndicatesCheckboxResume(edit) {
  return RESUME_CHECKBOX.test(String(edit?.body ?? edit?.diff ?? ''))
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
  // Rate-limit notices hide an earlier pause. An in-progress summary does the
  // same while CodeRabbit is reviewing. Pause and resume commands stay in the
  // conversation after CodeRabbit replaces its summary, so a later resume
  // command clears an old Review paused check. A checked Resume reviews box
  // in the summary edit history also clears that pause, because the checkbox
  // leaves no resume comment. A finished check does not clear a pause,
  // because a one-off review can finish while the pull request stays paused.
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
    // A command reply such as "Reviews have resumed." is not the summary
    // comment. It still means CodeRabbit lifted the pause, including when
    // the same reply also says the review is rate limited.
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

function laterPauseSignal(left, right) {
  const byTime = left.time.localeCompare(right.time)
  if (byTime !== 0) return byTime > 0
  return left.id > right.id
}

function commentResumeBoundary(comment) {
  // Same resume signals pause state uses, aside from pause and resume commands.
  // A paused summary is a pause, not a resume. A rate-limit notice and an
  // in-progress summary do not clear a pause.
  if (commentIndicatesPausedReview(comment)) return false
  if (commentIndicatesResumedReview(comment)) return true
  if (!isCodeRabbitSummary(comment)) return false
  if (commentIndicatesRateLimit(comment?.body)) return false
  if (commentIndicatesInProgressReview(comment)) return false
  return true
}

export function codeRabbitPauseOwnedByWorkflow(comments, edits = []) {
  // A leftover pause belongs to this workflow when every pause command after
  // the last resume was posted by github-actions[bot]. A resume is a resume
  // command, a ticked Resume reviews box, a CodeRabbit reply that reviews have
  // resumed, or a later CodeRabbit summary that is no longer paused. A later
  // pause from anyone else stays in place.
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
  const commands = flattenComments(comments)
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
  let owned = false
  for (const command of commands) {
    if (!isWorkflowLogin(command?.user?.login)) return false
    owned = true
  }
  return owned
}

export function pauseStepDecision({ paused, confirmed, owned }) {
  if (paused && confirmed) {
    return { post: false, resume: Boolean(owned) }
  }
  return { post: true, resume: Boolean(owned) || !paused }
}

function latestResumeCommand(comments) {
  const matches = flattenComments(comments).filter(
    (comment) => isPauseOrResumeCommand(comment) && commandText(comment) === CODERABBIT_RESUME_COMMENT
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
  if (fallbackFailureCount(issueComments, head, base, Date.now()) >= MAX_FALLBACK_FAILURES) {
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
    body: comment?.body ?? ''
  }))
}

export function exportCodeRabbitCommentEdits(pages) {
  const responses = Array.isArray(pages) ? pages : [pages]
  return responses.flatMap((page) => {
    const nodes = page?.data?.repository?.pullRequest?.comments?.nodes ?? []
    return nodes.flatMap((comment) => {
      if (!isCodeRabbitLogin(comment?.author?.login)) return []
      return (comment?.userContentEdits?.nodes ?? []).map((edit) => ({
        editedAt: edit?.editedAt ?? '',
        body: edit?.diff ?? ''
      }))
    })
  })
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
      body: comment?.body ?? ''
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

function readCommentEdits() {
  const graphqlPath = process.env.COMMENT_EDIT_GRAPHQL_PATH
  if (!graphqlPath) return []
  return exportCodeRabbitCommentEdits(JSON.parse(readFileSync(graphqlPath, 'utf8')))
}

function mainPaused(confirmOnly) {
  const input = {
    checks: readJson(process.env.CHECK_RUNS_PATH),
    comments: readComments(process.env.ISSUE_COMMENTS_PATH),
    edits: readCommentEdits()
  }
  const paused = confirmOnly ? codeRabbitConfirmsPaused(input) : codeRabbitReviewsPaused(input)
  console.log(paused ? 'CodeRabbit reviews are paused' : 'CodeRabbit reviews are not paused')
  const path = process.env.GITHUB_OUTPUT
  if (path) {
    appendFileSync(path, `paused=${paused ? 'true' : 'false'}\n`)
  }
  process.exit(paused ? 0 : 1)
}

function mainOwnedPause() {
  const owned = codeRabbitPauseOwnedByWorkflow(
    readComments(process.env.ISSUE_COMMENTS_PATH),
    readCommentEdits()
  )
  console.log(
    owned
      ? 'This workflow owns the CodeRabbit pause'
      : 'This workflow does not own the CodeRabbit pause'
  )
  const path = process.env.GITHUB_OUTPUT
  if (path) {
    appendFileSync(path, `owned=${owned ? 'true' : 'false'}\n`)
  }
  process.exit(owned ? 0 : 1)
}

function mainResumeAcknowledged() {
  const acknowledged = codeRabbitAcknowledgedResume({
    checks: readJson(process.env.CHECK_RUNS_PATH),
    comments: readComments(process.env.ISSUE_COMMENTS_PATH),
    edits: readCommentEdits()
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

function lookupPermission(login) {
  const path = `repos/${process.env.GITHUB_REPOSITORY}/collaborators/${encodeURIComponent(login)}/permission`
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = spawnSync('gh', ['api', path, '--jq', '.permission'], { encoding: 'utf8' })
    if (result.status === 0) return String(result.stdout ?? '').trim()
    if (/HTTP 404/.test(String(result.stderr ?? ''))) return 'none'
    if (attempt < 3) spawnSync('sleep', ['5'])
  }
  throw new Error(`Could not read the repository permission of ${login}`)
}

function mainCommandPermissions() {
  const path = process.env.ISSUE_COMMENTS_PATH
  try {
    writeFileSync(path, JSON.stringify(withCommandPermissions(readComments(path), lookupPermission)))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}

function mainEarlierHeads() {
  const heads = earlierReviewedHeads({
    comments: readComments(process.env.ISSUE_COMMENTS_PATH),
    reviews: readJson(process.env.PULL_REVIEWS_PATH),
    events: readJson(process.env.ISSUE_EVENTS_PATH),
    sha: process.env.HEAD_SHA
  })
  for (const head of heads) console.log(`${head.sha} ${head.base}`.trim())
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

function main() {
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
  if (process.argv.includes('--command-permissions')) {
    mainCommandPermissions()
    return
  }
  if (process.argv.includes('--earlier-heads')) {
    mainEarlierHeads()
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
    mainOwnedPause()
    return
  }
  if (process.argv.includes('--pause-decision')) {
    const decision = pauseStepDecision({
      paused: process.env.PAUSED === 'true',
      confirmed: process.env.CONFIRMED === 'true',
      owned: process.env.OWNED === 'true'
    })
    console.log(`post=${decision.post ? 'true' : 'false'}`)
    console.log(`resume=${decision.resume ? 'true' : 'false'}`)
    const path = process.env.GITHUB_OUTPUT
    if (path) {
      appendFileSync(
        path,
        `post=${decision.post ? 'true' : 'false'}\nresume=${decision.resume ? 'true' : 'false'}\n`
      )
    }
    return
  }
  if (process.argv.includes('--failure-count')) {
    const count = fallbackFailureCount(
      readComments(process.env.ISSUE_COMMENTS_PATH),
      process.env.HEAD_SHA,
      process.env.BASE_SHA
    )
    console.log(`failures=${count}`)
    process.exit(0)
  }
  const unknownOption = process.argv.slice(2).find((option) => option.startsWith('--'))
  if (unknownOption) {
    console.error(`Unknown option ${unknownOption}`)
    process.exit(1)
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
