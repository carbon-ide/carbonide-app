import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  alreadyReviewedHead,
  checkIndicatesRateLimit,
  commentIndicatesRateLimit,
  decideFallback,
  fallbackMarker,
  isCodeRabbitLogin,
  reviewedHeadDecision,
  trimReviewThreads
} from './coderabbit-limit.mjs'

const script = fileURLToPath(new URL('./coderabbit-limit.mjs', import.meta.url))

describe('CodeRabbit identity', () => {
  it('accepts the CodeRabbit bot logins', () => {
    expect(isCodeRabbitLogin('coderabbitai[bot]')).toBe(true)
    expect(isCodeRabbitLogin('coderabbitai')).toBe(true)
  })

  it('rejects other comment authors', () => {
    expect(isCodeRabbitLogin('lejio')).toBe(false)
    expect(isCodeRabbitLogin('claude[bot]')).toBe(false)
  })
})

describe('commentIndicatesRateLimit', () => {
  it('matches the included-review-limit comment', () => {
    expect(
      commentIndicatesRateLimit(
        '## Review limit reached\n\nYou have used all included reviews for this hour.'
      )
    ).toBe(true)
  })

  it('does not treat a paused, skipped, or finished review as the limit', () => {
    expect(commentIndicatesRateLimit('## Reviews paused\n\nThis branch is under active development.')).toBe(
      false
    )
    expect(commentIndicatesRateLimit('Review skipped')).toBe(false)
    expect(commentIndicatesRateLimit('Review finished')).toBe(false)
  })
})

describe('checkIndicatesRateLimit', () => {
  it('matches the passing CodeRabbit check titled Review rate limited', () => {
    expect(
      checkIndicatesRateLimit({
        name: 'CodeRabbit',
        app: { slug: 'coderabbitai' },
        output: { title: 'Review rate limited' }
      })
    ).toBe(true)
  })

  it('ignores pause, skip, and finished checks', () => {
    expect(
      checkIndicatesRateLimit({ name: 'CodeRabbit', app: { slug: 'coderabbitai' }, title: 'Review paused' })
    ).toBe(false)
    expect(
      checkIndicatesRateLimit({ name: 'CodeRabbit', app: { slug: 'coderabbitai' }, title: 'Review skipped' })
    ).toBe(false)
    expect(
      checkIndicatesRateLimit({ name: 'CodeRabbit', app: { slug: 'coderabbitai' }, title: 'Finished' })
    ).toBe(false)
  })

  it('ignores a matching title from another app', () => {
    expect(
      checkIndicatesRateLimit({
        name: 'CodeRabbit',
        app: { slug: 'other-app' },
        output: { title: 'Review rate limited' }
      })
    ).toBe(false)
  })
})

describe('decideFallback', () => {
  it('starts a review for a CodeRabbit rate-limit comment on a pull request', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15 })
  })

  it('ignores a paused CodeRabbit comment', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: '## Reviews paused'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('ignores a human comment that quotes the limit text', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'lejio' },
            body: 'Review limit reached'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('starts a manual dispatch for the requested pull request', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: { inputs: { pr_number: '15' } }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15, reason: 'manual dispatch' })
  })

  it('starts a review when CodeRabbit edits its own rate-limit comment', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          action: 'edited',
          sender: { login: 'coderabbitai[bot]' },
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15 })
  })

  it('ignores a human edit of a CodeRabbit rate-limit comment', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          action: 'edited',
          sender: { login: 'lejio' },
          issue: { number: 15, pull_request: {} },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('ignores a rate-limit comment on a plain issue', () => {
    expect(
      decideFallback({
        eventName: 'issue_comment',
        payload: {
          issue: { number: 9 },
          comment: {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review limit reached'
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('rejects a dispatch with an invalid pull request number', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: { inputs: { pr_number: 'nope' } }
      }).shouldRun
    ).toBe(false)
  })

  it('relays a Review rate limited check that names a pull request', () => {
    expect(
      decideFallback({
        eventName: 'check_run',
        payload: {
          check_run: {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            head_sha: 'abc',
            output: { title: 'Review rate limited' },
            pull_requests: [{ number: 15 }]
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15, headSha: 'abc' })
  })

  it('does not relay a finished CodeRabbit check', () => {
    expect(
      decideFallback({
        eventName: 'check_run',
        payload: {
          check_run: {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            head_sha: 'abc',
            output: { title: 'Finished' },
            pull_requests: [{ number: 15 }]
          }
        }
      }).shouldRun
    ).toBe(false)
  })

  it('does not relay a rate-limit check with no pull request', () => {
    expect(
      decideFallback({
        eventName: 'check_run',
        payload: {
          check_run: {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            head_sha: 'abc',
            output: { title: 'Review rate limited' },
            pull_requests: []
          }
        }
      }).shouldRun
    ).toBe(false)
  })
})

describe('alreadyReviewedHead', () => {
  it('detects the fallback marker posted by the workflow', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: `done\n${fallbackMarker(sha)}` }],
        sha
      )
    ).toBe(true)
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('other') }],
        sha
      )
    ).toBe(false)
  })

  it('ignores a marker posted by anyone other than the workflow', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead([{ user: { login: 'lejio' }, body: fallbackMarker(sha) }], sha)
    ).toBe(false)
  })

  it('reads markers from paginated comment pages', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [[{ user: { login: 'github-actions[bot]' }, body: fallbackMarker(sha) }]],
        sha
      )
    ).toBe(true)
  })
})

describe('reviewedHeadDecision', () => {
  it('skips a head that already has the workflow marker', () => {
    const sha = 'abc123'
    expect(
      reviewedHeadDecision({
        sha,
        issueComments: [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker(sha) }]
      })
    ).toMatchObject({ skip: true })
  })

  it('retries a head that has line comments but no finished marker', () => {
    expect(
      reviewedHeadDecision({
        sha: 'reviewed-head',
        issueComments: []
      })
    ).toMatchObject({ skip: false })
  })

  it('reviews a new head even when an earlier head already has a marker', () => {
    expect(
      reviewedHeadDecision({
        sha: 'new-head',
        issueComments: [
          { user: { login: 'github-actions[bot]' }, body: fallbackMarker('reviewed-head') }
        ]
      })
    ).toMatchObject({ skip: false })
  })
})

describe('trimReviewThreads', () => {
  it('keeps the fields a retry needs from paginated comments', () => {
    expect(
      trimReviewThreads([
        [
          {
            id: 7,
            in_reply_to_id: null,
            user: { login: 'github-actions[bot]' },
            path: 'scripts/coderabbit-limit.mjs',
            line: 12,
            original_commit_id: 'abc',
            body: 'finding'
          }
        ]
      ])
    ).toEqual([
      {
        id: 7,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: 'scripts/coderabbit-limit.mjs',
        line: 12,
        original_commit_id: 'abc',
        body: 'finding'
      }
    ])
  })
})

function runScript(args, env, scriptPath = script) {
  const dir = mkdtempSync(join(tmpdir(), 'coderabbit-limit-'))
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: output, ...env }
  })
  return { result, output: readFileSync(output, 'utf8') }
}

describe('coderabbit-limit CLI', () => {
  it('writes the workflow outputs for a rate-limit comment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-event-'))
    const eventPath = join(dir, 'event.json')
    writeFileSync(
      eventPath,
      JSON.stringify({
        issue: { number: 15, pull_request: {} },
        comment: { user: { login: 'coderabbitai[bot]' }, body: 'Review limit reached' }
      })
    )
    const { result, output } = runScript([], {
      GITHUB_EVENT_NAME: 'issue_comment',
      GITHUB_EVENT_PATH: eventPath
    })
    expect(result.status).toBe(0)
    expect(output).toContain('should_run=true')
    expect(output).toContain('pr_number=15')
  })

  it('writes skip=false when a head has comments but no finished marker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    const threads = join(dir, 'threads.json')
    writeFileSync(issues, '[[]]')
    writeFileSync(
      reviews,
      JSON.stringify([
        [{ user: { login: 'github-actions[bot]' }, original_commit_id: 'abc', body: 'finding' }]
      ])
    )
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      REVIEW_THREADS_PATH: threads,
      HEAD_SHA: 'abc'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=false')
    expect(JSON.parse(readFileSync(threads, 'utf8'))).toEqual([
      {
        id: null,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: '',
        line: null,
        original_commit_id: 'abc',
        body: 'finding'
      }
    ])
  })

  it('writes skip=true when the finished marker is already on the head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-done-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    writeFileSync(
      issues,
      JSON.stringify([[{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('abc') }]])
    )
    writeFileSync(reviews, '[[]]')
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      HEAD_SHA: 'abc'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=true')
  })

  it('runs the CLI when the script path contains a space', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit limit '))
    const copy = join(dir, 'coderabbit-limit.mjs')
    writeFileSync(copy, readFileSync(script))
    const eventPath = join(dir, 'event.json')
    writeFileSync(
      eventPath,
      JSON.stringify({
        issue: { number: 15, pull_request: {} },
        comment: { user: { login: 'coderabbitai[bot]' }, body: 'Review limit reached' }
      })
    )
    const { result, output } = runScript(
      [],
      {
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: eventPath
      },
      copy
    )
    expect(result.status).toBe(0)
    expect(output).toContain('should_run=true')
    expect(output).toContain('pr_number=15')
  })
})
