import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  alreadyReviewedHead,
  checkIndicatesFinishedReview,
  codeRabbitBusyHead,
  codeRabbitFinishedHead,
  codeRabbitReviewsPaused,
  commentIndicatesRateLimit,
  flattenCheckRuns,
  flattenComments,
  isCodeRabbitLogin,
  reviewIndicatesFinishedHead
} from './coderabbit-limit.mjs'

export const MARKER_AUTHORS = new Set(['github-actions[bot]'])
export const LOOP_MARKER = /<!-- review-loop:v1\n([\s\S]*?)\n-->/
export const MAX_FIX_ATTEMPTS = 5

export const ACTIONS = {
  IDLE: 'idle',
  CLAUDE_APPLY_CODERABBIT: 'claude_apply_coderabbit',
  CURSOR_CHECK_CLAUDE_FIX: 'cursor_check_claude_fix',
  CURSOR_APPLY_CLAUDE: 'cursor_apply_claude',
  CLAUDE_CHECK_CURSOR_FIX: 'claude_check_cursor_fix',
  AWAIT_NEXT_REVIEW: 'await_next_review'
}

const CLAUDE_APPLY_PHASES = new Set(['claude-applied', 'claude-apply-skipped'])
const CURSOR_APPLY_PHASES = new Set(['cursor-applied', 'cursor-apply-skipped'])

export function encodeLoopMarker(state) {
  return `<!-- review-loop:v1\n${JSON.stringify(state)}\n-->`
}

export function parseLoopMarker(body) {
  const match = LOOP_MARKER.exec(String(body ?? ''))
  if (!match) return null
  try {
    const state = JSON.parse(match[1])
    if (!state || typeof state !== 'object' || !state.phase) return null
    return state
  } catch {
    return null
  }
}

export function loopStates(comments) {
  return flattenComments(comments)
    .filter((comment) => MARKER_AUTHORS.has(String(comment?.user?.login ?? '')))
    .map((comment) => {
      const state = parseLoopMarker(comment?.body)
      if (!state) return null
      return {
        ...state,
        commentId: Number(comment?.id ?? 0),
        createdAt: String(comment?.created_at ?? comment?.updated_at ?? '')
      }
    })
    .filter(Boolean)
    .sort((left, right) => {
      const byTime = left.createdAt.localeCompare(right.createdAt)
      if (byTime !== 0) return byTime
      return left.commentId - right.commentId
    })
}

export function latestLoopState(comments) {
  return loopStates(comments).at(-1) ?? null
}

export function isClaudeReviewLogin(login) {
  const value = String(login ?? '')
  return value === 'claude' || value === 'claude[bot]' || MARKER_AUTHORS.has(value)
}

export function isLoopControlComment(comment) {
  const body = String(comment?.body ?? '').trim()
  if (parseLoopMarker(body)) return true
  if (body.includes('<!-- claude-review-fallback:')) return true
  if (body === '@coderabbitai pause' || body === '@coderabbitai resume') return true
  return false
}

function threadRoot(thread) {
  const comments = Array.isArray(thread?.comments) ? thread.comments : [thread]
  return comments.find((comment) => !comment?.in_reply_to_id) ?? comments[0] ?? thread
}

export function unresolvedThreads(threads, predicate) {
  return (Array.isArray(threads) ? threads : [])
    .filter((thread) => !thread?.isResolved)
    .map((thread) => {
      const root = threadRoot(thread)
      return {
        id: root?.id ?? thread?.id ?? null,
        user: root?.user ?? thread?.user ?? '',
        path: root?.path ?? thread?.path ?? '',
        line: root?.line ?? thread?.line ?? null,
        body: root?.body ?? thread?.body ?? '',
        isResolved: Boolean(thread?.isResolved)
      }
    })
    .filter((thread) => thread.id != null && predicate(thread))
}

export function unresolvedCodeRabbitThreads(threads) {
  return unresolvedThreads(threads, (thread) => isCodeRabbitLogin(thread.user))
}

export function unresolvedClaudeReviewThreads(threads) {
  return unresolvedThreads(
    threads,
    (thread) => isClaudeReviewLogin(thread.user) && !isLoopControlComment(thread)
  )
}

export function parseJsonObject(text) {
  const value = String(text ?? '')
  const start = value.indexOf('{')
  const end = value.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(value.slice(start, end + 1))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function appliedIds(state) {
  return (Array.isArray(state?.applied) ? state.applied : [])
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0)
}

export function evaluateCheckVerdict({ appliedIds: ids, verdict }) {
  const applied = (Array.isArray(ids) ? ids : []).map((value) => Number(value))
  if (!verdict || typeof verdict !== 'object') {
    return { pass: false, reason: 'checker did not return a verdict' }
  }
  if (verdict.extraChanges === true) {
    return { pass: false, reason: 'checker found changes the comments did not ask for' }
  }
  if (verdict.pass !== true) {
    return { pass: false, reason: String(verdict.reason ?? 'checker did not pass the fix') }
  }
  const results = Array.isArray(verdict.applied) ? verdict.applied : []
  for (const id of applied) {
    const item = results.find((entry) => Number(entry?.id) === id)
    if (!item || item.fixed !== true) {
      return { pass: false, reason: `applied comment ${id} was not confirmed fixed` }
    }
  }
  return { pass: true, reason: 'each applied comment is fixed and the diff stayed in scope' }
}

export function fixAttemptCount(comments, fromSha, phasePrefix) {
  return loopStates(comments).filter(
    (state) =>
      String(state.fromSha ?? '') === String(fromSha ?? '') &&
      String(state.phase ?? '').startsWith(phasePrefix)
  ).length
}

function idle(reason) {
  return { action: ACTIONS.IDLE, reason, actor: null }
}

function act(action, reason, actor) {
  return { action, reason, actor }
}

export function actorForAction(action) {
  if (action === ACTIONS.CLAUDE_APPLY_CODERABBIT || action === ACTIONS.CLAUDE_CHECK_CURSOR_FIX) {
    return 'claude'
  }
  if (action === ACTIONS.CURSOR_CHECK_CLAUDE_FIX || action === ACTIONS.CURSOR_APPLY_CLAUDE) {
    return 'cursor'
  }
  return null
}

export function cursorMayApply(source) {
  return source === 'claude'
}

export function claudeMayApply(source) {
  return source === 'coderabbit'
}

function codeRabbitReviewing({ checks, reviews, sha }) {
  const busy = codeRabbitBusyHead({ checks, reviews, sha })
  return busy.skip && String(busy.reason).includes('still reviewing')
}

function claudeReviewFinished({ comments, sha, baseSha }) {
  return alreadyReviewedHead(comments, sha, baseSha)
}

function rateLimited({ comments, checks }) {
  if (flattenComments(comments).some((comment) => isCodeRabbitLogin(comment?.user?.login) && commentIndicatesRateLimit(comment?.body))) {
    return true
  }
  return flattenCheckRuns(checks).some(
    (check) =>
      String(check?.name ?? '') === 'CodeRabbit' &&
      String(check?.app?.slug ?? '') === 'coderabbitai' &&
      String(check?.title ?? check?.output?.title ?? '') === 'Review rate limited'
  )
}

export function decideReviewLoop({
  eventName,
  payload,
  headSha,
  baseSha,
  comments,
  checks,
  reviews,
  threads
}) {
  const head = String(headSha ?? '')
  const base = String(baseSha ?? '')
  if (!head) return idle('missing head sha')

  if (eventName === 'workflow_dispatch') {
    const sender = String(payload?.sender?.login ?? '')
    if (sender !== 'github-actions[bot]' && sender !== 'github-actions') {
      return idle('manual workflow dispatch does not start the review loop')
    }
  }

  const latest = latestLoopState(comments)
  const paused = codeRabbitReviewsPaused({ checks, comments })
  const reviewing = codeRabbitReviewing({ checks, reviews, sha: head })

  if (latest?.phase === 'claude-applied' && String(latest.toSha ?? '') === head) {
    return act(
      ACTIONS.CURSOR_CHECK_CLAUDE_FIX,
      'Claude pushed a CodeRabbit fix that Cursor has not checked',
      'cursor'
    )
  }

  if (latest?.phase === 'cursor-applied' && String(latest.toSha ?? '') === head) {
    return act(
      ACTIONS.CLAUDE_CHECK_CURSOR_FIX,
      'Cursor pushed a Claude-review fix that Claude has not checked',
      'claude'
    )
  }

  if (latest?.phase === 'cursor-check-failed' && String(latest.toSha ?? latest.fromSha ?? '') === head) {
    if (fixAttemptCount(comments, latest.fromSha, 'claude-applied') >= MAX_FIX_ATTEMPTS) {
      return idle('Claude fix check failed too many times')
    }
    return act(
      ACTIONS.CLAUDE_APPLY_CODERABBIT,
      'Cursor sent the CodeRabbit fix back to Claude',
      'claude'
    )
  }

  if (latest?.phase === 'claude-check-failed' && String(latest.toSha ?? latest.fromSha ?? '') === head) {
    if (fixAttemptCount(comments, latest.fromSha, 'cursor-applied') >= MAX_FIX_ATTEMPTS) {
      return idle('Cursor fix check failed too many times')
    }
    return act(
      ACTIONS.CURSOR_APPLY_CLAUDE,
      'Claude sent the review fix back to Cursor',
      'cursor'
    )
  }

  if (
    (latest?.phase === 'cursor-check-passed' || latest?.phase === 'claude-check-passed') &&
    String(latest.toSha ?? '') === head
  ) {
    return act(
      ACTIONS.AWAIT_NEXT_REVIEW,
      'the fix check passed, so the next review of this commit still runs',
      null
    )
  }

  if (reviewing) {
    return idle('CodeRabbit is still reviewing this head')
  }

  if (paused && !claudeReviewFinished({ comments, sha: head, baseSha: base })) {
    return idle('CodeRabbit is paused while Claude reviews')
  }

  const coderabbitOpen = unresolvedCodeRabbitThreads(threads)
  if (
    codeRabbitFinishedHead({ checks, reviews, sha: head }) &&
    coderabbitOpen.length > 0 &&
    !(latest && CLAUDE_APPLY_PHASES.has(latest.phase) && String(latest.fromSha ?? '') === head)
  ) {
    return act(
      ACTIONS.CLAUDE_APPLY_CODERABBIT,
      'CodeRabbit finished and Claude applies the chosen comments',
      'claude'
    )
  }

  const claudeOpen = unresolvedClaudeReviewThreads(threads)
  if (
    claudeReviewFinished({ comments, sha: head, baseSha: base }) &&
    claudeOpen.length > 0 &&
    !(latest && CURSOR_APPLY_PHASES.has(latest.phase) && String(latest.fromSha ?? '') === head)
  ) {
    return act(
      ACTIONS.CURSOR_APPLY_CLAUDE,
      'Claude finished the fallback review and Cursor applies the chosen comments',
      'cursor'
    )
  }

  if (rateLimited({ comments, checks }) && !codeRabbitFinishedHead({ checks, reviews, sha: head })) {
    return idle('CodeRabbit hit its review limit; the Claude fallback workflow reviews after the pause is confirmed')
  }

  return idle('no review-loop action for this head')
}

export function checkIndicatesCodeRabbitFinished(check, sha) {
  return checkIndicatesFinishedReview(check, sha)
}

export function reviewIndicatesCodeRabbitFinished(review, sha) {
  return reviewIndicatesFinishedHead(review, sha)
}

function writeOutputs(decision) {
  const path = process.env.GITHUB_OUTPUT
  if (!path) return
  appendFileSync(
    path,
    [
      `action=${decision.action}`,
      `actor=${decision.actor ?? ''}`,
      `reason=${decision.reason}`
    ].join('\n') + '\n'
  )
}

function readJson(path) {
  if (!path) return []
  return JSON.parse(readFileSync(path, 'utf8'))
}

function mainDecide() {
  const eventPath = process.env.GITHUB_EVENT_PATH
  const payload = eventPath ? JSON.parse(readFileSync(eventPath, 'utf8')) : {}
  const decision = decideReviewLoop({
    eventName: process.env.GITHUB_EVENT_NAME,
    payload,
    headSha: process.env.HEAD_SHA,
    baseSha: process.env.BASE_SHA,
    comments: flattenComments(readJson(process.env.ISSUE_COMMENTS_PATH)),
    checks: readJson(process.env.CHECK_RUNS_PATH),
    reviews: flattenComments(readJson(process.env.PULL_REVIEWS_PATH)),
    threads: readJson(process.env.REVIEW_THREADS_PATH)
  })
  console.log(`${decision.action}: ${decision.reason}`)
  writeOutputs(decision)
}

function mainVerdict() {
  const applied = JSON.parse(process.env.APPLIED_IDS ?? '[]')
  const verdict = JSON.parse(readFileSync(process.env.VERDICT_PATH, 'utf8'))
  const result = evaluateCheckVerdict({ appliedIds: applied, verdict })
  console.log(result.reason)
  const path = process.env.GITHUB_OUTPUT
  if (path) {
    appendFileSync(path, `pass=${result.pass ? 'true' : 'false'}\nreason=${result.reason}\n`)
  }
  process.exit(result.pass ? 0 : 1)
}

function main() {
  if (process.argv.includes('--verdict')) {
    mainVerdict()
    return
  }
  mainDecide()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
