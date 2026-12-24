import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const CODERABBIT_LOGINS = new Set(['coderabbitai', 'coderabbitai[bot]'])
const RATE_LIMIT_COMMENT = /review limit reached/i
const RATE_LIMIT_CHECK_TITLE = 'Review rate limited'
const NON_LIMIT_CHECK_TITLES = new Set([
  'Review paused',
  'Review skipped',
  'Finished',
  'Review completed',
  'Review approved'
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
  if (name !== 'CodeRabbit') return false
  if (NON_LIMIT_CHECK_TITLES.has(title)) return false
  return title === RATE_LIMIT_CHECK_TITLE
}

export function fallbackMarker(sha) {
  return `<!-- claude-review-fallback:${sha} -->`
}

export function alreadyReviewedHead(comments, sha) {
  const marker = fallbackMarker(sha)
  return (comments ?? []).some((comment) => String(comment?.body ?? '').includes(marker))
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

export function decideFallback({ eventName, payload, trialBranch }) {
  if (eventName === 'workflow_dispatch') {
    const prNumber = Number(payload?.inputs?.pr_number)
    if (!Number.isInteger(prNumber) || prNumber < 1) {
      return skip('workflow_dispatch is missing a pull request number')
    }
    return run(prNumber, null, 'manual dispatch')
  }

  if (eventName === 'issue_comment') {
    if (!payload?.issue?.pull_request) {
      return skip('comment is not on a pull request')
    }
    if (!isCodeRabbitLogin(payload?.comment?.user?.login)) {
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

  if (eventName === 'pull_request') {
    const headRef = payload?.pull_request?.head?.ref
    if (!trialBranch || headRef !== trialBranch) {
      return skip('pull request is not the fallback trial branch')
    }
    return run(
      payload.pull_request.number,
      payload.pull_request.head?.sha ?? null,
      'trial review of the fallback workflow pull request'
    )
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

function main() {
  const eventName = process.env.GITHUB_EVENT_NAME
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (!eventName || !eventPath) {
    console.error('GITHUB_EVENT_NAME and GITHUB_EVENT_PATH are required')
    process.exit(1)
  }

  const payload = JSON.parse(readFileSync(eventPath, 'utf8'))
  const decision = decideFallback({
    eventName,
    payload,
    trialBranch: process.env.TRIAL_BRANCH || ''
  })

  console.log(decision.reason)
  writeOutputs(decision)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
