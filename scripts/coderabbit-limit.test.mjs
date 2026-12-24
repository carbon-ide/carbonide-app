import { describe, expect, it } from 'vitest'
import {
  alreadyReviewedHead,
  checkIndicatesRateLimit,
  commentIndicatesRateLimit,
  decideFallback,
  fallbackMarker,
  isCodeRabbitLogin
} from './coderabbit-limit.mjs'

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
        output: { title: 'Review rate limited' }
      })
    ).toBe(true)
  })

  it('ignores pause, skip, and finished checks', () => {
    expect(checkIndicatesRateLimit({ name: 'CodeRabbit', title: 'Review paused' })).toBe(false)
    expect(checkIndicatesRateLimit({ name: 'CodeRabbit', title: 'Review skipped' })).toBe(false)
    expect(checkIndicatesRateLimit({ name: 'CodeRabbit', title: 'Finished' })).toBe(false)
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

  it('starts a trial review only for the fallback branch', () => {
    expect(
      decideFallback({
        eventName: 'pull_request',
        trialBranch: 'feat/lejio/claude-review-fallback',
        payload: {
          pull_request: {
            number: 16,
            head: { ref: 'feat/lejio/claude-review-fallback', sha: 'abc' }
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 16, headSha: 'abc' })

    expect(
      decideFallback({
        eventName: 'pull_request',
        trialBranch: 'feat/lejio/claude-review-fallback',
        payload: {
          pull_request: {
            number: 15,
            head: { ref: 'feat/lejio/shared-adapter-interface', sha: 'def' }
          }
        }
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
            head_sha: 'abc',
            output: { title: 'Review rate limited' },
            pull_requests: [{ number: 15 }]
          }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15, headSha: 'abc' })
  })
})

describe('alreadyReviewedHead', () => {
  it('detects the fallback marker for the same head commit', () => {
    const sha = 'abc123'
    expect(alreadyReviewedHead([{ body: `done\n${fallbackMarker(sha)}` }], sha)).toBe(true)
    expect(alreadyReviewedHead([{ body: fallbackMarker('other') }], sha)).toBe(false)
  })
})
