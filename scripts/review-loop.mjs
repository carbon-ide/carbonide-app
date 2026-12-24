import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  alreadyReviewedHead,
  checkIndicatesFinishedReview,
  checkIndicatesUnfinishedReview,
  codeRabbitFinishedHead,
  codeRabbitReviewsPaused,
  commentIndicatesRateLimit,
  flattenCheckRuns,
  flattenComments,
  hasWritePermission,
  isCodeRabbitLogin,
  isReviewBotLogin,
  readCommentEdits,
  reviewIndicatesFinishedHead,
  workflowOwnsPause
} from './coderabbit-limit.mjs'

export { flattenComments }

export const MARKER_AUTHORS = new Set(['github-actions[bot]'])
export const LOOP_MARKER = /<!-- review-loop:v1\n([\s\S]*?)\n-->/
export const MAX_FIX_ATTEMPTS = 5
export const MAX_REVIEW_ROUNDS = 5

export const ACTIONS = {
  IDLE: 'idle',
  CLAUDE_APPLY_CODERABBIT: 'claude_apply_coderabbit',
  CURSOR_CHECK_CLAUDE_FIX: 'cursor_check_claude_fix',
  CURSOR_APPLY_CLAUDE: 'cursor_apply_claude',
  CLAUDE_CHECK_CURSOR_FIX: 'claude_check_cursor_fix',
  AWAIT_NEXT_REVIEW: 'await_next_review'
}

const CLAUDE_APPLY_PHASES = new Set(['claude-applied', 'claude-apply-skipped'])
const PASSED_PHASES = new Set(['cursor-check-passed', 'claude-check-passed'])
const STOP_PHASES = new Set(['claude-retry-unchanged', 'cursor-retry-unchanged'])

export function encodeLoopMarker(state) {
  // Escape > so agent text cannot close the HTML comment. JSON.parse restores it.
  return `<!-- review-loop:v1\n${JSON.stringify(state).replaceAll('>', '\\u003e')}\n-->`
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
  return (
    value === 'claude' ||
    value === 'claude[bot]' ||
    value === 'github-actions' ||
    MARKER_AUTHORS.has(value)
  )
}

export function isLoopControlComment(comment) {
  const body = String(comment?.body ?? '').trim()
  if (parseLoopMarker(body)) return true
  if (body.includes('<!-- claude-review-fallback:')) return true
  if (body === '@coderabbitai pause' || body === '@coderabbitai resume') return true
  if (body.includes('<!-- review-loop-limit:')) return true
  return false
}

function commentId(comment) {
  const value = Number(comment?.id ?? comment?.databaseId ?? 0)
  return Number.isInteger(value) && value > 0 ? value : null
}

function parentId(comment) {
  const value = Number(comment?.in_reply_to_id ?? comment?.replyTo?.databaseId ?? 0)
  return Number.isInteger(value) && value > 0 ? value : null
}

export function groupReviewThreads(threads) {
  const list = Array.isArray(threads) ? threads : []
  if (list.some((thread) => Array.isArray(thread?.comments))) {
    return list.map((thread) => ({
      isResolved: Boolean(thread?.isResolved),
      comments: thread.comments
    }))
  }

  const byId = new Map()
  for (const comment of list) {
    const id = commentId(comment)
    if (id) byId.set(id, comment)
  }

  function rootOf(comment) {
    let current = comment
    const seen = new Set()
    while (parentId(current)) {
      const parent = byId.get(parentId(current))
      if (!parent || seen.has(commentId(current))) break
      seen.add(commentId(current))
      current = parent
    }
    return current
  }

  const groups = new Map()
  for (const comment of list) {
    const root = rootOf(comment)
    const id = commentId(root) ?? commentId(comment)
    if (!id) continue
    if (!groups.has(id)) {
      groups.set(id, {
        isResolved: Boolean(root?.isResolved ?? comment?.isResolved),
        comments: []
      })
    }
    groups.get(id).comments.push(comment)
    if (comment?.isResolved) groups.get(id).isResolved = true
  }
  return [...groups.values()]
}

function commentLogin(comment) {
  const user = comment?.user
  if (user && typeof user === 'object') return String(user.login ?? '')
  return String(user ?? '')
}

function commentCreatedAt(comment) {
  return String(comment?.created_at ?? comment?.createdAt ?? '')
}

export function replyMayReachAgent(comment) {
  const login = commentLogin(comment)
  if (isReviewBotLogin(login) || isCodeRabbitLogin(login)) return true
  return hasWritePermission(comment?.permission ?? comment?.author_permission)
}

function threadConversation(thread) {
  const comments = Array.isArray(thread?.comments) ? thread.comments : [thread]
  const root = comments.find((comment) => !parentId(comment)) ?? comments[0] ?? thread
  return {
    id: commentId(root) ?? commentId(thread),
    user: root?.user ?? thread?.user ?? '',
    path: root?.path ?? thread?.path ?? '',
    line: root?.line ?? thread?.line ?? null,
    body: root?.body ?? thread?.body ?? '',
    createdAt: commentCreatedAt(root) || commentCreatedAt(thread),
    isResolved: Boolean(thread?.isResolved ?? root?.isResolved),
    comments: comments
      .filter((comment) => !parentId(comment) || replyMayReachAgent(comment))
      .map((comment) => ({
        id: commentId(comment),
        user: comment?.user ?? '',
        body: comment?.body ?? '',
        createdAt: commentCreatedAt(comment),
        permission: comment?.permission ?? '',
        in_reply_to_id: parentId(comment)
      }))
  }
}

export function passedAppliedIds(comments) {
  return new Set(passedAppliedTimes(comments).keys())
}

export function passedAppliedTimes(comments) {
  const times = new Map()
  for (const state of loopStates(comments)) {
    if (!PASSED_PHASES.has(String(state.phase ?? ''))) continue
    for (const id of appliedIds(state)) times.set(id, String(state.loadedAt || state.createdAt || ''))
  }
  return times
}

function threadHasPersonReplyAfter(thread, time) {
  const since = String(time ?? '')
  if (!since) return false
  return (thread.comments ?? []).some((comment) => {
    if (!comment.in_reply_to_id) return false
    const login = commentLogin(comment)
    if (isReviewBotLogin(login) || isCodeRabbitLogin(login)) return false
    if (!hasWritePermission(comment?.permission ?? comment?.author_permission)) return false
    const replyTime = String(comment.createdAt ?? comment.created_at ?? '')
    return Boolean(replyTime) && replyTime > since
  })
}

function skippedIds(state) {
  return (Array.isArray(state?.skipped) ? state.skipped : [])
    .map((entry) => Number(entry?.id ?? entry))
    .filter((value) => Number.isInteger(value) && value > 0)
}

export function skippedThreadIds(comments) {
  const skipped = new Map()
  for (const state of loopStates(comments)) {
    for (const id of skippedIds(state)) skipped.set(id, state)
  }
  return skipped
}

function threadHasReplyAfter(thread, state) {
  const skipTime = String(state?.loadedAt || state?.createdAt || '')
  if (!skipTime) return false
  return (thread.comments ?? []).some((comment) => {
    if (!comment.in_reply_to_id) return false
    if (!replyMayReachAgent(comment)) return false
    const replyTime = String(comment.createdAt ?? comment.created_at ?? '')
    return Boolean(replyTime) && replyTime > skipTime
  })
}

export function unresolvedThreads(threads, predicate, { comments = [] } = {}) {
  const done = passedAppliedTimes(comments)
  const skipped = skippedThreadIds(comments)
  return groupReviewThreads(threads)
    .filter((thread) => !thread?.isResolved)
    .map((thread) => threadConversation(thread))
    .filter((thread) => {
      if (thread.id == null || !predicate(thread)) return false
      if (done.has(thread.id) && !threadHasPersonReplyAfter(thread, done.get(thread.id))) return false
      const skip = skipped.get(thread.id)
      if (skip && !threadHasReplyAfter(thread, skip)) return false
      return true
    })
}

export function unresolvedCodeRabbitThreads(threads, comments = []) {
  return unresolvedThreads(threads, (thread) => isCodeRabbitLogin(thread.user), { comments })
}

export function unresolvedClaudeReviewThreads(threads, comments = []) {
  return unresolvedThreads(
    threads,
    (thread) => isClaudeReviewLogin(thread.user) && !isLoopControlComment(thread),
    { comments }
  )
}

export function codeRabbitReviewBodies(reviews, sha) {
  const head = String(sha ?? '')
  return flattenComments(reviews)
    .filter((review) => isCodeRabbitLogin(review?.user?.login))
    .filter((review) => !head || String(review?.commit_id ?? '') === head)
    .map((review) => String(review?.body ?? '').trim())
    .filter(Boolean)
}

export function reviewBodiesNeedPerson(bodies) {
  return (Array.isArray(bodies) ? bodies : []).some((body) => {
    const text = String(body ?? '')
    if (!text) return false
    if (/no actionable comments|will not have any comments|review completed|lgtm/i.test(text) && text.length < 400) {
      return false
    }
    return text.length >= 80
  })
}

function matchingBrace(text, start) {
  let depth = 0
  let quote = ''
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = ''
      continue
    }
    if (char === '"') {
      quote = char
      continue
    }
    if (char === '{') depth += 1
    if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

export function parseJsonObject(text) {
  const value = String(text ?? '')
  for (let start = 0; start < value.length; start += 1) {
    if (value[start] !== '{') continue
    const end = matchingBrace(value, start)
    if (end < 0) continue
    try {
      const parsed = JSON.parse(value.slice(start, end + 1))
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        ('applied' in parsed || 'pass' in parsed)
      ) {
        return parsed
      }
    } catch {
      // Try the next opening brace. A sentence can contain braces before the JSON.
    }
  }
  return null
}

export function appliedIds(state) {
  return (Array.isArray(state?.applied) ? state.applied : [])
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0)
}

export function roundAppliedIds(comments, roundSha) {
  const ids = new Set()
  for (const state of loopStates(comments)) {
    if (String(state.roundSha ?? state.fromSha ?? '') !== String(roundSha ?? '')) continue
    const phase = String(state.phase ?? '')
    if (!phase.includes('applied') && !phase.includes('check') && !phase.includes('skipped')) continue
    for (const id of appliedIds(state)) ids.add(id)
    for (const entry of Array.isArray(state?.skipped) ? state.skipped : []) {
      const id = Number(entry?.id ?? entry)
      if (!Number.isInteger(id) || id < 1) continue
      // A retry drops an earlier fix only when it says the fix was reverted.
      if (entry?.reverted !== true) continue
      ids.delete(id)
    }
  }
  return [...ids]
}

export function roundBodyApplied(comments, roundSha) {
  let applied = false
  for (const state of loopStates(comments)) {
    if (String(state.roundSha ?? state.fromSha ?? '') !== String(roundSha ?? '')) continue
    if (state.bodyApplied === true) applied = true
  }
  return applied
}

export function isRetryOfHead(latest, headSha) {
  const phase = String(latest?.phase ?? '')
  const failedFirstApply =
    phase.endsWith('-apply-failed') && String(latest?.roundSha ?? '') === String(latest?.toSha ?? '')
  const retryPhase =
    phase.endsWith('-check-failed') ||
    (phase.endsWith('-apply-failed') && !failedFirstApply) ||
    phase.endsWith('-check-error') ||
    phase.endsWith('-retry-unchanged')
  return Boolean(
    latest &&
      retryPhase &&
      String(latest.toSha ?? latest.fromSha ?? '') === String(headSha ?? '')
  )
}

export function reviewBodySha(latest, headSha) {
  const head = String(headSha ?? '')
  const phase = String(latest?.phase ?? '')
  const round = String(latest?.roundSha ?? latest?.fromSha ?? head)
  const waiting =
    (phase.endsWith('-applied') ||
      phase.endsWith('-check-failed') ||
      phase.endsWith('-check-error') ||
      phase.endsWith('-apply-failed')) &&
    String(latest?.toSha ?? '') === head
  return waiting ? round : head
}

function timeMs(value) {
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : NaN
}

export function reviewRoundCount(comments, sinceIso = '', currentHead = '') {
  const rounds = new Set()
  const since = sinceIso ? timeMs(sinceIso) : NaN
  const head = String(currentHead ?? '')
  for (const state of loopStates(comments)) {
    if (sinceIso) {
      const created = timeMs(state.createdAt)
      if (Number.isFinite(since) && Number.isFinite(created) && created <= since) continue
      if (!Number.isFinite(since) && String(state.createdAt ?? '') <= String(sinceIso)) continue
    }
    const round = String(state.roundSha ?? state.fromSha ?? '')
    if (!round || (head && round === head)) continue
    rounds.add(round)
  }
  return rounds.size
}

export function unfinishedStepState({ latest, headSha, action }) {
  const head = String(headSha ?? '')
  const checkAction = String(action ?? '').includes('_check_')
  const retry = isRetryOfHead(latest, head) || Boolean(latest && checkAction)
  const phase =
    action === 'cursor_check_claude_fix' || action === 'claude_apply_coderabbit'
      ? action === 'cursor_check_claude_fix'
        ? 'cursor-check-error'
        : 'claude-apply-failed'
      : action === 'claude_check_cursor_fix'
        ? 'claude-check-error'
        : 'cursor-apply-failed'
  return {
    phase,
    roundSha: retry ? (latest.roundSha ?? latest.fromSha ?? head) : head,
    fromSha: head,
    toSha: head,
    applied: latest?.applied ?? [],
    reason: retry ? (latest.reason ?? 'the loop step did not finish') : 'the loop step did not finish',
    summary: 'the loop step did not finish'
  }
}

export function publishFailureState({ latest, headSha, toSha, action, decision, loadedAt }) {
  const head = String(headSha ?? '')
  const published = String(toSha ?? '')
  const retry = isRetryOfHead(latest, head)
  const loaded = String(loadedAt || latest?.loadedAt || '')
  if (published) {
    return {
      phase: action === 'claude_apply_coderabbit' ? 'claude-applied' : 'cursor-applied',
      roundSha: retry ? (latest.roundSha ?? latest.fromSha ?? head) : head,
      fromSha: head,
      toSha: published,
      ...(loaded ? { loadedAt: loaded } : {}),
      applied: Array.isArray(decision?.applied) ? decision.applied : (latest?.applied ?? []),
      skipped: Array.isArray(decision?.skipped) ? decision.skipped : [],
      bodyApplied: decision?.bodyApplied === true,
      summary: decision?.summary ?? 'the publish step finished the push'
    }
  }
  return {
    phase: action === 'claude_apply_coderabbit' ? 'claude-apply-failed' : 'cursor-apply-failed',
    roundSha: retry ? (latest.roundSha ?? latest.fromSha ?? head) : head,
    fromSha: head,
    toSha: head,
    applied: latest?.applied ?? [],
    reason: retry ? (latest.reason ?? 'the publish step did not finish') : 'the publish step did not finish',
    summary: 'the publish step did not finish'
  }
}

export function escapeLoopComment(text) {
  return String(text ?? '').replaceAll('<!--', '&lt;!--')
}

function rootIdForComment(threads, id) {
  const value = Number(id)
  if (!Number.isInteger(value) || value < 1) return null
  for (const thread of groupReviewThreads(threads)) {
    const comments = Array.isArray(thread?.comments) ? thread.comments : []
    const root = comments.find((comment) => !parentId(comment)) ?? comments[0] ?? thread
    const rootId = commentId(root) ?? commentId(thread) ?? Number(thread?.id ?? 0)
    if (rootId === value) return rootId
    if (comments.some((comment) => commentId(comment) === value || Number(comment?.id) === value)) {
      return rootId || null
    }
  }
  for (const thread of Array.isArray(threads) ? threads : []) {
    if (Number(thread?.id) === value) return value
    if ((thread?.comments ?? []).some((comment) => Number(comment?.id) === value)) {
      return Number(thread.id) || null
    }
  }
  return null
}

export function previousAppliedIds(comments, latest, headSha) {
  if (!isRetryOfHead(latest, headSha)) return []
  return roundAppliedIds(comments, latest?.roundSha ?? latest?.fromSha ?? headSha)
}

export function retryApplyThreads(threads, comments, latest, headSha) {
  const list = Array.isArray(threads) ? threads : []
  if (!isRetryOfHead(latest, headSha)) return list
  const ids = new Set(roundAppliedIds(comments, latest?.roundSha ?? latest?.fromSha ?? headSha))
  return list.filter((thread) => ids.has(Number(thread?.id)))
}

export function appliedCheckComments(threads, appliedIds) {
  const applied = new Set((Array.isArray(appliedIds) ? appliedIds : []).map(Number))
  return groupReviewThreads(threads)
    .map((thread) => {
      const comments = Array.isArray(thread?.comments) ? thread.comments : []
      const root = comments.find((comment) => !parentId(comment)) ?? comments[0]
      return {
        id: commentId(root) ?? Number(thread?.id ?? 0) ?? null,
        user: root?.user ?? thread?.user ?? '',
        body: root?.body ?? thread?.body ?? '',
        comments: comments.filter((comment) => !parentId(comment) || replyMayReachAgent(comment))
      }
    })
    .filter((thread) => applied.has(Number(thread.id)))
}

export function completeApplyDecision(decision, threads, previousApplied = []) {
  const applied = new Set()
  for (const id of appliedIds(decision)) {
    const root = rootIdForComment(threads, id)
    if (root) applied.add(root)
  }
  const previous = new Set(
    (Array.isArray(previousApplied) ? previousApplied : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )
  const skipped = (Array.isArray(decision?.skipped) ? decision.skipped : [])
    .map((entry) => {
      const raw = Number(entry?.id ?? entry)
      return {
        id: rootIdForComment(threads, entry?.id ?? entry) ?? (previous.has(raw) ? raw : null),
        reason: String(entry?.reason ?? 'skipped'),
        reverted: entry?.reverted === true
      }
    })
    .filter((entry) => Number.isInteger(entry.id) && entry.id > 0)
  const reverted = new Set(skipped.filter((entry) => entry.reverted).map((entry) => entry.id))
  for (const id of previousApplied) {
    const value = Number(id)
    if (!Number.isInteger(value) || value < 1) continue
    if (reverted.has(value)) applied.delete(value)
    else applied.add(value)
  }
  const keptSkipped = skipped.filter((entry) => entry.reverted || !applied.has(entry.id))
  const seen = new Set([...applied, ...keptSkipped.map((entry) => entry.id)])
  for (const thread of Array.isArray(threads) ? threads : []) {
    const id = Number(thread?.id ?? 0)
    if (!Number.isInteger(id) || id < 1 || seen.has(id)) continue
    keptSkipped.push({ id, reason: 'not selected', reverted: false })
    seen.add(id)
  }
  return {
    ...decision,
    applied: [...applied],
    skipped: keptSkipped.map(({ reverted, ...entry }) => (reverted ? { ...entry, reverted: true } : entry))
  }
}

export function visibleSkippedSummary(skipped) {
  const entries = Array.isArray(skipped) ? skipped : []
  if (entries.length === 0) return 'No comments were skipped.'
  return entries
    .map((entry) => {
      const id = Number(entry?.id ?? entry)
      const reason = escapeLoopComment(entry?.reason ?? 'skipped')
      return `- ${id}: ${reason}`
    })
    .join('\n')
}

export function evaluateCheckVerdict({ appliedIds: ids, verdict }) {
  const applied = (Array.isArray(ids) ? ids : []).map((value) => Number(value))
  if (!verdict || typeof verdict !== 'object') {
    return { pass: false, reason: 'checker did not return a verdict' }
  }
  if (verdict.extraChanges === true) {
    return {
      pass: false,
      reason: `checker found changes the comments did not ask for: ${String(verdict.reason ?? 'no details given')}`
    }
  }
  if (verdict.pass !== true) {
    return { pass: false, reason: String(verdict.reason ?? 'checker did not pass the fix') }
  }
  const results = Array.isArray(verdict.applied) ? verdict.applied : []
  for (const id of applied) {
    const item = results.find((entry) => Number(entry?.id) === id)
    if (!item || item.fixed !== true) {
      const detail = String(verdict.reason ?? '').trim()
      return {
        pass: false,
        reason: detail
          ? `applied comment ${id} was not confirmed fixed: ${detail}`
          : `applied comment ${id} was not confirmed fixed`
      }
    }
  }
  return { pass: true, reason: 'each applied comment is fixed and the diff stayed in scope' }
}

export function fixAttemptCount(comments, roundSha, phasePrefix) {
  return loopStates(comments).filter(
    (state) =>
      String(state.roundSha ?? state.fromSha ?? '') === String(roundSha ?? '') &&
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

function codeRabbitReviewing({ checks, sha }) {
  return flattenCheckRuns(checks).some((check) => checkIndicatesUnfinishedReview(check, sha))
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

function roundShaOf(state) {
  return String(state?.roundSha ?? state?.fromSha ?? '')
}

function processRoundCutoff() {
  return String(process.env.ROUND_CUTOFF ?? '')
}

export function decideReviewLoop({
  eventName,
  payload,
  headSha,
  baseSha,
  comments,
  checks,
  reviews,
  threads,
  edits = [],
  roundCutoff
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
  const paused = codeRabbitReviewsPaused({ checks, comments, edits })
  const reviewing = codeRabbitReviewing({ checks, reviews, sha: head })
  const coderabbitDone = codeRabbitFinishedHead({ checks, reviews, sha: head })
  const claudeDone = claudeReviewFinished({ comments, sha: head, baseSha: base })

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

  if (isRetryOfHead(latest, head) && latest.phase === 'cursor-check-failed') {
    if (fixAttemptCount(comments, roundShaOf(latest), 'claude-applied') >= MAX_FIX_ATTEMPTS) {
      return idle('Claude fix check failed too many times')
    }
    return act(
      ACTIONS.CLAUDE_APPLY_CODERABBIT,
      'Cursor sent the CodeRabbit fix back to Claude',
      'claude'
    )
  }

  if (isRetryOfHead(latest, head) && latest.phase === 'claude-check-failed') {
    if (fixAttemptCount(comments, roundShaOf(latest), 'cursor-applied') >= MAX_FIX_ATTEMPTS) {
      return idle('Cursor fix check failed too many times')
    }
    return act(
      ACTIONS.CURSOR_APPLY_CLAUDE,
      'Claude sent the review fix back to Cursor',
      'cursor'
    )
  }

  if (latest?.phase === 'cursor-check-error' && String(latest.toSha ?? latest.fromSha ?? '') === head) {
    if (fixAttemptCount(comments, roundShaOf(latest), 'cursor-check') >= MAX_FIX_ATTEMPTS) {
      return idle('Claude fix check failed too many times')
    }
    return act(ACTIONS.CURSOR_CHECK_CLAUDE_FIX, 'The Claude fix check did not finish and runs again', 'cursor')
  }

  if (latest?.phase === 'claude-check-error' && String(latest.toSha ?? latest.fromSha ?? '') === head) {
    if (fixAttemptCount(comments, roundShaOf(latest), 'claude-check') >= MAX_FIX_ATTEMPTS) {
      return idle('Cursor fix check failed too many times')
    }
    return act(ACTIONS.CLAUDE_CHECK_CURSOR_FIX, 'The Cursor fix check did not finish and runs again', 'claude')
  }

  if (latest?.phase === 'claude-apply-failed' && String(latest.toSha ?? latest.fromSha ?? '') === head) {
    if (fixAttemptCount(comments, roundShaOf(latest), 'claude-apply') >= MAX_FIX_ATTEMPTS) {
      return idle('Claude fix check failed too many times')
    }
    return act(ACTIONS.CLAUDE_APPLY_CODERABBIT, 'The CodeRabbit fix did not finish and goes back to Claude', 'claude')
  }

  if (latest?.phase === 'cursor-apply-failed' && String(latest.toSha ?? latest.fromSha ?? '') === head) {
    if (fixAttemptCount(comments, roundShaOf(latest), 'cursor-apply') >= MAX_FIX_ATTEMPTS) {
      return idle('Cursor fix check failed too many times')
    }
    return act(ACTIONS.CURSOR_APPLY_CLAUDE, 'The Claude-review fix did not finish and goes back to Cursor', 'cursor')
  }

  if (STOP_PHASES.has(String(latest?.phase ?? '')) && String(latest?.toSha ?? '') === head) {
    return idle('a retry left the failed fix unchanged and needs a person')
  }

  if (reviewing) {
    return idle('CodeRabbit is still reviewing this head')
  }

  if (
    (latest?.phase === 'cursor-check-passed' || latest?.phase === 'claude-check-passed') &&
    String(latest.toSha ?? '') === head &&
    paused &&
    !coderabbitDone &&
    !claudeDone &&
    !workflowOwnsPause(comments, edits)
  ) {
    const decision = act(
      ACTIONS.AWAIT_NEXT_REVIEW,
      'the fix check passed, and CodeRabbit is paused, so this commit still needs a review',
      null
    )
    decision.notice = 'needs-review'
    return decision
  }

  if (paused && !claudeDone && !coderabbitDone) {
    return idle('CodeRabbit is paused while Claude reviews')
  }

  const reviewFinished = coderabbitDone || claudeDone
  const coderabbitOpen = unresolvedCodeRabbitThreads(threads, comments)
  const reviewBodies = codeRabbitReviewBodies(reviews, head)
  const latestBodyReviewAt = flattenComments(reviews)
    .filter((review) => isCodeRabbitLogin(review?.user?.login))
    .filter((review) => String(review?.commit_id ?? '') === head)
    .filter((review) => reviewBodiesNeedPerson([String(review?.body ?? '').trim()]))
    .map((review) => String(review?.submitted_at ?? review?.submittedAt ?? ''))
    .filter(Boolean)
    .sort()
    .at(-1) ?? ''
  const roundSha = String(latest?.roundSha ?? latest?.fromSha ?? head)
  const firstRoundApply = loopStates(comments).find((state) => {
    if (!CLAUDE_APPLY_PHASES.has(String(state.phase ?? ''))) return false
    return String(state.roundSha ?? state.fromSha ?? '') === roundSha
  })
  const roundLoadedAt = String(firstRoundApply?.loadedAt || firstRoundApply?.createdAt || '')
  const laterBody = Boolean(roundLoadedAt && latestBodyReviewAt && latestBodyReviewAt > roundLoadedAt)
  const bodiesOpen =
    reviewBodiesNeedPerson(reviewBodies) &&
    (laterBody ||
      !loopStates(comments).some((state) => {
        if (!CLAUDE_APPLY_PHASES.has(String(state.phase ?? ''))) return false
        if (String(state.fromSha ?? '') !== head) return false
        if (state.bodySkipped !== true && state.bodyApplied !== true) return false
        if (state.bodyApplied === true && String(state.toSha ?? '') === head) {
          const passed = loopStates(comments).find(
            (item) =>
              PASSED_PHASES.has(String(item.phase ?? '')) &&
              String(item.toSha ?? '') === head &&
              String(item.createdAt ?? '') >= String(state.createdAt ?? '')
          )
          if (!passed) return false
          if (latestBodyReviewAt && latestBodyReviewAt > String(state.loadedAt || state.createdAt || '')) return false
          return true
        }
        if (latestBodyReviewAt && latestBodyReviewAt > String(state.loadedAt || state.createdAt || '')) return false
        return true
      }))
  const startingRound =
    reviewFinished &&
    (coderabbitOpen.length > 0 ||
      bodiesOpen ||
      unresolvedClaudeReviewThreads(threads, comments).length > 0)
  if (
    startingRound &&
    reviewRoundCount(comments, roundCutoff ?? processRoundCutoff(), head) >= MAX_REVIEW_ROUNDS
  ) {
    return idle('review loop ran too many times')
  }

  if (reviewFinished && (coderabbitOpen.length > 0 || bodiesOpen)) {
    return act(
      ACTIONS.CLAUDE_APPLY_CODERABBIT,
      'A review finished and Claude applies the chosen CodeRabbit comments',
      'claude'
    )
  }

  const claudeOpen = unresolvedClaudeReviewThreads(threads, comments)
  if (reviewFinished && claudeOpen.length > 0) {
    return act(
      ACTIONS.CURSOR_APPLY_CLAUDE,
      'A review finished and Cursor applies the chosen Claude comments',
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

  if (rateLimited({ comments, checks }) && !coderabbitDone) {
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
      `reason=${String(decision.reason ?? '').replace(/\s+/g, ' ')}`,
      `notice=${decision.notice ?? ''}`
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
    threads: readJson(process.env.REVIEW_THREADS_PATH),
    edits: readCommentEdits(process.env.COMMENT_EDIT_GRAPHQL_PATH),
    roundCutoff: process.env.ROUND_CUTOFF
  })
  console.log(`${decision.action}: ${decision.reason}`)
  writeOutputs(decision)
}

function mainVerdict() {
  const applied = JSON.parse(process.env.APPLIED_IDS ?? '[]')
  const verdict = JSON.parse(readFileSync(process.env.VERDICT_PATH, 'utf8'))
  const result = evaluateCheckVerdict({ appliedIds: applied, verdict })
  console.log(result.reason)
  const resultPath = process.env.VERDICT_RESULT_PATH
  if (resultPath) writeFileSync(resultPath, JSON.stringify(result))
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
