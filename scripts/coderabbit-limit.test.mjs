import { chmodSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  alreadyReviewedHead,
  checkIndicatesFinishedReview,
  checkIndicatesPausedReview,
  checkIndicatesRateLimit,
  codeRabbitAcknowledgedResume,
  codeRabbitBusyHead,
  codeRabbitConfirmsPaused,
  codeRabbitFinishedHead,
  codeRabbitReviewsPaused,
  commentIndicatesPausedReview,
  commentIndicatesRateLimit,
  decideFallback,
  exportReviewThreads,
  fallbackFailureCount,
  fallbackFailureMarker,
  fallbackMarker,
  flattenCheckRuns,
  isCodeRabbitLogin,
  isTrustedPauseAuthor,
  permissionFromGhResult,
  permissionLoginFile,
  readCommentEdits,
  permissionLogins,
  reviewedHeadDecision,
  unreadablePauseCommandAuthors,
  trimReviewThreads,
  workflowOwnsPause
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

  it('refuses a manual dispatch even when a pull request number is given', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: {
          sender: { login: 'lejio' },
          inputs: { pr_number: '15' }
        }
      })
    ).toMatchObject({
      shouldRun: false,
      reason: 'manual workflow dispatch does not start a Claude review'
    })
  })

  it('starts a review only for the rate-limit check relay dispatch', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: {
          sender: { login: 'github-actions[bot]' },
          inputs: { pr_number: '15' }
        }
      })
    ).toMatchObject({ shouldRun: true, prNumber: 15, reason: 'CodeRabbit rate-limit check relay' })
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

  it('rejects a relay dispatch with an invalid pull request number', () => {
    expect(
      decideFallback({
        eventName: 'workflow_dispatch',
        payload: {
          sender: { login: 'github-actions[bot]' },
          inputs: { pr_number: 'nope' }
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
    const baseSha = 'def456'
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: `done\n${fallbackMarker(sha, baseSha)}` }],
        sha,
        baseSha
      )
    ).toBe(true)
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('other', baseSha) }],
        sha,
        baseSha
      )
    ).toBe(false)
  })

  it('ignores a marker posted by anyone other than the workflow', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'lejio' }, body: fallbackMarker(sha, 'def456') }],
        sha,
        'def456'
      )
    ).toBe(false)
  })

  it('reads markers from paginated comment pages', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [[{ user: { login: 'github-actions[bot]' }, body: fallbackMarker(sha, 'def456') }]],
        sha,
        'def456'
      )
    ).toBe(true)
  })

  it('does not treat a head-only marker as a finished review', () => {
    const sha = 'abc123'
    expect(
      alreadyReviewedHead(
        [{ user: { login: 'github-actions[bot]' }, body: `<!-- claude-review-fallback:${sha} -->` }],
        sha,
        'def456'
      )
    ).toBe(false)
  })
})

describe('reviewedHeadDecision', () => {
  it('skips a head that already has the workflow marker', () => {
    const sha = 'abc123'
    expect(
      reviewedHeadDecision({
        sha,
        baseSha: 'def456',
        issueComments: [
          { user: { login: 'github-actions[bot]' }, body: fallbackMarker(sha, 'def456') }
        ]
      })
    ).toMatchObject({ skip: true })
  })

  it('retries a head that has line comments but no finished marker', () => {
    expect(
      reviewedHeadDecision({
        sha: 'reviewed-head',
        baseSha: 'base-head',
        issueComments: []
      })
    ).toMatchObject({ skip: false })
  })

  it('reviews a new head even when an earlier head already has a marker', () => {
    expect(
      reviewedHeadDecision({
        sha: 'new-head',
        baseSha: 'base-head',
        issueComments: [
          {
            user: { login: 'github-actions[bot]' },
            body: fallbackMarker('reviewed-head', 'base-head')
          }
        ]
      })
    ).toMatchObject({ skip: false })
  })

  it('reviews the same head again when the base commit changed', () => {
    expect(
      reviewedHeadDecision({
        sha: 'same-head',
        baseSha: 'new-base',
        issueComments: [
          {
            user: { login: 'github-actions[bot]' },
            body: fallbackMarker('same-head', 'old-base')
          }
        ]
      })
    ).toMatchObject({ skip: false })
  })

  it('does not skip when the base sha is missing', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        issueComments: [
          { user: { login: 'github-actions[bot]' }, body: fallbackMarker('abc123', 'def456') }
        ]
      })
    ).toMatchObject({ skip: false })
  })

  it('skips a head that CodeRabbit already finished reviewing', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [],
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                head_sha: 'abc123',
                status: 'completed',
                conclusion: 'success',
                app: { slug: 'coderabbitai' },
                output: { title: 'Finished' }
              }
            ]
          }
        ]
      })
    ).toMatchObject({ skip: true, reason: 'CodeRabbit already reviewed abc123' })
  })

  it('stops after two Claude failures on the same head and base', () => {
    const failed = (id) => ({
      id,
      created_at: new Date().toISOString(),
      user: { login: 'github-actions[bot]' },
      body: fallbackFailureMarker('abc123', 'def456')
    })
    expect(fallbackFailureCount([failed(1)], 'abc123', 'def456')).toBe(1)
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [failed(1), failed(2)]
      })
    ).toMatchObject({ skip: true })
  })

  it('skips a head that CodeRabbit is still reviewing', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [],
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                head_sha: 'abc123',
                status: 'in_progress',
                app: { slug: 'coderabbitai' },
                output: { title: 'Review in progress' }
              }
            ]
          }
        ]
      })
    ).toMatchObject({ skip: true, reason: 'CodeRabbit is still reviewing abc123' })
  })

  it('still reviews a head when CodeRabbit only reported the review limit', () => {
    expect(
      reviewedHeadDecision({
        sha: 'abc123',
        baseSha: 'def456',
        issueComments: [],
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                head_sha: 'abc123',
                status: 'completed',
                conclusion: 'success',
                app: { slug: 'coderabbitai' },
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ]
      })
    ).toMatchObject({ skip: false })
  })
})

describe('codeRabbitFinishedHead', () => {
  const finishedCheck = {
    name: 'CodeRabbit',
    head_sha: 'abc123',
    status: 'completed',
    conclusion: 'success',
    app: { slug: 'coderabbitai' },
    output: { title: 'Finished' }
  }

  it('detects a finished CodeRabbit check on that head', () => {
    expect(checkIndicatesFinishedReview(finishedCheck, 'abc123')).toBe(true)
    expect(codeRabbitFinishedHead({ checks: [finishedCheck], sha: 'abc123' })).toBe(true)
  })

  it('reads finished checks from paginated check-run pages', () => {
    expect(flattenCheckRuns([{ check_runs: [finishedCheck] }])).toEqual([finishedCheck])
    expect(
      codeRabbitFinishedHead({
        checks: [{ check_runs: [finishedCheck] }],
        sha: 'abc123'
      })
    ).toBe(true)
  })

  it('does not treat a rate-limit, pause, or unfinished check as a finished review', () => {
    expect(
      checkIndicatesFinishedReview(
        { ...finishedCheck, output: { title: 'Review rate limited' } },
        'abc123'
      )
    ).toBe(false)
    expect(
      checkIndicatesFinishedReview({ ...finishedCheck, output: { title: 'Review paused' } }, 'abc123')
    ).toBe(false)
    expect(
      checkIndicatesFinishedReview({ ...finishedCheck, status: 'in_progress', conclusion: null }, 'abc123')
    ).toBe(false)
    expect(checkIndicatesFinishedReview({ ...finishedCheck, head_sha: 'other' }, 'abc123')).toBe(false)
    expect(
      checkIndicatesFinishedReview({ ...finishedCheck, app: { slug: 'other-app' } }, 'abc123')
    ).toBe(false)
  })

  it('detects a CodeRabbit pull request review of that head', () => {
    expect(
      codeRabbitFinishedHead({
        reviews: [[{ user: { login: 'coderabbitai[bot]' }, commit_id: 'abc123', state: 'COMMENTED', body: 'Review completed' }]],
        sha: 'abc123'
      })
    ).toBe(true)
  })

  it('does not treat an empty CodeRabbit reply review as a finished review', () => {
    expect(
      codeRabbitFinishedHead({
        reviews: [{ user: { login: 'coderabbitai[bot]' }, commit_id: 'abc123', state: 'COMMENTED', body: '' }],
        sha: 'abc123'
      })
    ).toBe(false)
  })

  it('ignores a CodeRabbit review of a different head', () => {
    expect(
      codeRabbitFinishedHead({
        reviews: [{ user: { login: 'coderabbitai[bot]' }, commit_id: 'older', state: 'COMMENTED', body: 'Review completed' }],
        sha: 'abc123'
      })
    ).toBe(false)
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
        isResolved: false,
        body: 'finding',
        created_at: '',
        author_association: '',
        permission: ''
      }
    ])
  })
})

describe('exportReviewThreads', () => {
  it('keeps resolution state from GraphQL review threads', () => {
    expect(
      exportReviewThreads([
        {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: true,
                      path: 'scripts/coderabbit-limit.mjs',
                      comments: {
                        nodes: [
                          {
                            databaseId: 9,
                            body: 'resolved finding',
                            path: 'scripts/coderabbit-limit.mjs',
                            line: 12,
                            originalCommit: { oid: 'abc' },
                            author: { login: 'github-actions[bot]' },
                            replyTo: null
                          }
                        ]
                      }
                    },
                    {
                      isResolved: false,
                      path: '.github/workflows/claude-review-fallback.yml',
                      comments: {
                        nodes: [
                          {
                            databaseId: 10,
                            body: 'open finding',
                            path: '.github/workflows/claude-review-fallback.yml',
                            originalLine: 20,
                            originalCommit: { oid: 'abc' },
                            author: { login: 'github-actions[bot]' },
                            replyTo: { databaseId: 9 }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ])
    ).toEqual([
      {
        id: 9,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: 'scripts/coderabbit-limit.mjs',
        line: 12,
        original_commit_id: 'abc',
        isResolved: true,
        body: 'resolved finding',
        created_at: '',
        author_association: '',
        permission: ''
      },
      {
        id: 10,
        in_reply_to_id: 9,
        user: 'github-actions[bot]',
        path: '.github/workflows/claude-review-fallback.yml',
        line: 20,
        original_commit_id: 'abc',
        isResolved: false,
        body: 'open finding',
        created_at: '',
        author_association: '',
        permission: ''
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

  it('runs the CLI when the script path is a symlink', () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-limit-link-'))
    const copy = join(dir, 'coderabbit-limit.mjs')
    const link = join(dir, 'coderabbit-limit-link.mjs')
    writeFileSync(copy, readFileSync(script))
    symlinkSync(copy, link)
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
      link
    )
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
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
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
        isResolved: false,
        body: 'finding',
        created_at: '',
        author_association: '',
        permission: ''
      }
    ])
  })

  it('exports GraphQL review threads with resolution state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-graphql-'))
    const issues = join(dir, 'issues.json')
    const graphql = join(dir, 'graphql.json')
    const threads = join(dir, 'threads.json')
    writeFileSync(issues, '[[]]')
    writeFileSync(
      graphql,
      JSON.stringify([
        {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: true,
                      path: 'scripts/coderabbit-limit.mjs',
                      comments: {
                        nodes: [
                          {
                            databaseId: 4,
                            body: 'resolved',
                            path: 'scripts/coderabbit-limit.mjs',
                            line: 8,
                            originalCommit: { oid: 'abc' },
                            author: { login: 'github-actions[bot]' }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ])
    )
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_THREAD_GRAPHQL_PATH: graphql,
      REVIEW_THREADS_PATH: threads,
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=false')
    expect(JSON.parse(readFileSync(threads, 'utf8'))).toEqual([
      {
        id: 4,
        in_reply_to_id: null,
        user: 'github-actions[bot]',
        path: 'scripts/coderabbit-limit.mjs',
        line: 8,
        original_commit_id: 'abc',
        isResolved: true,
        body: 'resolved',
        created_at: '',
        author_association: '',
        permission: ''
      }
    ])
  })

  it('writes skip=true when the finished marker is already on the head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-done-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    writeFileSync(
      issues,
      JSON.stringify([
        [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('abc', 'base') }]
      ])
    )
    writeFileSync(reviews, '[[]]')
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=true')
  })

  it('writes skip=true when CodeRabbit already finished that head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-finished-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    const checks = join(dir, 'checks.json')
    const pullReviews = join(dir, 'pull-reviews.json')
    writeFileSync(issues, '[[]]')
    writeFileSync(reviews, '[[]]')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              head_sha: 'abc',
              status: 'completed',
              conclusion: 'success',
              app: { slug: 'coderabbitai' },
              output: { title: 'Finished' }
            }
          ]
        }
      ])
    )
    writeFileSync(pullReviews, '[[]]')
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      CHECK_RUNS_PATH: checks,
      PULL_REVIEWS_PATH: pullReviews,
      HEAD_SHA: 'abc',
      BASE_SHA: 'base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=true')
  })

  it('does not skip the same head after the base commit changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-dedup-base-'))
    const issues = join(dir, 'issues.json')
    const reviews = join(dir, 'reviews.json')
    writeFileSync(
      issues,
      JSON.stringify([
        [{ user: { login: 'github-actions[bot]' }, body: fallbackMarker('abc', 'old-base') }]
      ])
    )
    writeFileSync(reviews, '[[]]')
    const { result, output } = runScript(['--dedup'], {
      ISSUE_COMMENTS_PATH: issues,
      REVIEW_COMMENTS_PATH: reviews,
      HEAD_SHA: 'abc',
      BASE_SHA: 'new-base'
    })
    expect(result.status).toBe(0)
    expect(output).toContain('skip=false')
  })

  it('exits 0 from --paused only when CodeRabbit shows the review as paused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-paused-'))
    const checks = join(dir, 'checks.json')
    const comments = join(dir, 'comments.json')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              output: { title: 'Review paused' }
            }
          ]
        }
      ])
    )
    writeFileSync(comments, '[[]]')
    const paused = runScript(['--paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(paused.result.status).toBe(0)
    expect(paused.output).toContain('paused=true')

    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              output: { title: 'Review rate limited' }
            }
          ]
        }
      ])
    )
    const open = runScript(['--paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(open.result.status).toBe(1)
    expect(open.output).toContain('paused=false')

    const confirmed = runScript(['--confirmed-paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(confirmed.result.status).toBe(1)
    expect(confirmed.output).toContain('paused=false')

    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              output: { title: 'Review paused' }
            }
          ]
        }
      ])
    )
    const confirmedPause = runScript(['--confirmed-paused'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(confirmedPause.result.status).toBe(0)
    expect(confirmedPause.output).toContain('paused=true')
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

  it('builds the permission login list from the comment files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-permissions-'))
    const comments = join(dir, 'comments.json')
    const threads = join(dir, 'threads.json')
    const logins = join(dir, 'logins.txt')
    const permissions = join(dir, 'permissions.json')
    const failed = join(dir, 'failed.json')
    const gh = join(dir, 'gh')
    writeFileSync(
      comments,
      JSON.stringify([[{ user: { login: 'coderabbitai[bot]' } }, { user: { login: 'github-actions[bot]' } }]])
    )
    writeFileSync(threads, JSON.stringify([{ user: 'lejio' }]))
    writeFileSync(
      gh,
      '#!/bin/sh\nlogin=$(printf "%s" "$*" | sed -n "s#.*collaborators/\\([^/]*\\)/permission.*#\\1#p")\nif [ "$login" = "lejio" ]; then echo admin; else echo read; fi\n'
    )
    chmodSync(gh, 0o755)
    const { result } = runScript(['--lookup-permissions'], {
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'carbon-ide/carbonide-app',
      PERMISSION_COMMENT_PATHS: `${comments}:${threads}`,
      PERMISSION_LOGINS_PATH: logins,
      PERMISSIONS_PATH: permissions,
      FAILED_LOGINS_PATH: failed
    })
    expect(result.status).toBe(0)
    expect(readFileSync(logins, 'utf8')).toBe('coderabbitai[bot]\ngithub-actions[bot]\nlejio\n')
    expect(JSON.parse(readFileSync(permissions, 'utf8'))).toEqual({
      'coderabbitai[bot]': 'read',
      'github-actions[bot]': 'read',
      lejio: 'admin'
    })
    expect(JSON.parse(readFileSync(failed, 'utf8'))).toEqual([])
  })

  it('exits 0 from --owned-pause only when this workflow owns the pause', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-owned-'))
    const comments = join(dir, 'comments.json')
    writeFileSync(
      comments,
      JSON.stringify([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        }
      ])
    )
    const owned = runScript(['--owned-pause'], { ISSUE_COMMENTS_PATH: comments })
    expect(owned.result.status).toBe(0)
    writeFileSync(
      comments,
      JSON.stringify([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@coderabbitai pause'
        }
      ])
    )
    const person = runScript(['--owned-pause'], { ISSUE_COMMENTS_PATH: comments })
    expect(person.result.status).toBe(1)
  })

  it('exits 0 from --busy when CodeRabbit is still reviewing the head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-busy-'))
    const checks = join(dir, 'checks.json')
    const reviews = join(dir, 'reviews.json')
    writeFileSync(
      checks,
      JSON.stringify([
        {
          check_runs: [
            {
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              head_sha: 'abc123',
              status: 'in_progress'
            }
          ]
        }
      ])
    )
    writeFileSync(reviews, '[]')
    const busy = runScript(['--busy'], {
      CHECK_RUNS_PATH: checks,
      PULL_REVIEWS_PATH: reviews,
      HEAD_SHA: 'abc123'
    })
    expect(busy.result.status).toBe(0)
    expect(busy.output).toContain('skip=true')
  })

  it('exits 0 from --resume-acknowledged only after CodeRabbit confirms the resume', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-resume-'))
    const checks = join(dir, 'checks.json')
    const comments = join(dir, 'comments.json')
    writeFileSync(checks, '[[]]')
    writeFileSync(
      comments,
      JSON.stringify([
        {
          id: 1,
          created_at: '2026-12-24T02:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai resume'
        }
      ])
    )
    const waiting = runScript(['--resume-acknowledged'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(waiting.result.status).toBe(1)
    writeFileSync(
      comments,
      JSON.stringify([
        {
          id: 1,
          created_at: '2026-12-24T02:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai resume'
        },
        {
          id: 2,
          created_at: '2026-12-24T02:01:00Z',
          updated_at: '2026-12-24T02:01:00Z',
          user: { login: 'coderabbitai[bot]' },
          body: 'Reviews have resumed'
        }
      ])
    )
    const resumed = runScript(['--resume-acknowledged'], {
      CHECK_RUNS_PATH: checks,
      ISSUE_COMMENTS_PATH: comments
    })
    expect(resumed.result.status).toBe(0)
  })

  it('writes the looked-up permission onto each comment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-annotate-'))
    const comments = join(dir, 'comments.json')
    const permissions = join(dir, 'permissions.json')
    writeFileSync(
      comments,
      JSON.stringify([{ user: { login: 'lejio' }, body: '@coderabbitai pause' }])
    )
    writeFileSync(permissions, JSON.stringify({ lejio: 'admin' }))
    const { result } = runScript(['--annotate-permissions'], {
      COMMENTS_PATH: comments,
      PERMISSIONS_PATH: permissions
    })
    expect(result.status).toBe(0)
    expect(JSON.parse(readFileSync(comments, 'utf8'))).toEqual([
      { user: { login: 'lejio' }, body: '@coderabbitai pause', permission: 'admin' }
    ])
  })

  it('marks a pause author unreadable when the permission lookup failed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-unreadable-'))
    const comments = join(dir, 'comments.json')
    const failed = join(dir, 'failed.json')
    writeFileSync(
      comments,
      JSON.stringify([{ user: { login: 'lejio' }, body: '@coderabbitai pause while I rebase' }])
    )
    writeFileSync(failed, JSON.stringify(['lejio']))
    const blocked = runScript(['--pause-authors-readable'], {
      ISSUE_COMMENTS_PATH: comments,
      FAILED_LOGINS_PATH: failed
    })
    expect(blocked.result.status).toBe(1)
    writeFileSync(failed, '[]')
    const readable = runScript(['--pause-authors-readable'], {
      ISSUE_COMMENTS_PATH: comments,
      FAILED_LOGINS_PATH: failed
    })
    expect(readable.result.status).toBe(0)
  })
})

describe('fallback review diff', () => {
  it('pins the review to the captured merge base and head', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
      'utf8'
    )
    expect(workflow).toContain('git diff "$BASE_SHA" "$HEAD_SHA" > /tmp/review.diff')
    expect(workflow).toContain('/tmp/review.diff')
    expect(workflow).not.toContain('Bash(git diff *)')
    expect(workflow).not.toContain('git diff origin/${{ steps.pr.outputs.base_ref }}')
  })

  it('loads CodeRabbit checks and reviews before deciding to run Claude', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
      'utf8'
    )
    expect(workflow).toContain('commits/${HEAD_SHA}/check-runs?filter=all')
    expect(workflow).toContain('pulls/${PR_NUMBER}/reviews')
    expect(workflow).toContain('CHECK_RUNS_PATH=/tmp/check-runs.json')
    expect(workflow).toContain('PULL_REVIEWS_PATH=/tmp/pull-reviews.json')
  })

  it('refuses a manual dispatch and pauses CodeRabbit around the Claude review', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
      'utf8'
    )
    expect(workflow).toContain('A manual dispatch does not start a review')
    expect(workflow).toContain("-f body='@coderabbitai pause'")
    expect(workflow).toContain("-f body='@coderabbitai resume'")
    expect(workflow).toContain("always() && steps.pause.outputs.resume == 'true'")
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --paused')
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --confirmed-paused')
    expect(workflow).toContain('COMMENT_EDIT_GRAPHQL_PATH=/tmp/pause-comment-edits.json')
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --owned-pause')
    expect(workflow).toContain('/tmp/pause-comment-edits.json')
    expect(workflow).toContain('node scripts/coderabbit-limit.mjs --busy')
    expect(workflow.indexOf('Skip if CodeRabbit is still reviewing this head')).toBeGreaterThan(
      workflow.indexOf('Pause CodeRabbit for the Claude review')
    )
    expect(workflow).toContain('steps.busy.outputs.skip != \'true\'')
    expect(workflow).toContain('--model claude-opus-5-6 --effort max')
    expect(workflow).toContain('check-runs?filter=all')
    expect(workflow).toContain('Claude does not review while CodeRabbit can still review')
    expect(workflow).toContain('A person already paused pull request')
    expect(workflow).toContain("@coderabbitai review")
    expect(workflow).toContain('--lookup-permissions')
    expect(workflow).toContain('--pause-authors-readable')
    expect(workflow).toContain('author { login }')
    expect(workflow).toContain('CodeRabbit resumed pull request')
    expect(workflow).not.toContain('Reviewing anyway')
    const saveHelper = workflow.indexOf('cp scripts/coderabbit-limit.mjs "$RUNNER_TEMP/coderabbit-limit.mjs"')
    const reviewCheckout = workflow.indexOf('ref: ${{ steps.pr.outputs.head_sha }}')
    expect(saveHelper).toBeGreaterThan(-1)
    expect(reviewCheckout).toBeGreaterThan(saveHelper)
    expect(workflow).toContain('node "$RUNNER_TEMP/coderabbit-limit.mjs" --resume-acknowledged')
    expect(workflow).toContain('node "$RUNNER_TEMP/coderabbit-limit.mjs" --owned-pause')
    expect(workflow).toContain('the resume could not be sent')
    expect(workflow).toContain('claude-review-fallback-failed:')
    expect(workflow).toContain("steps.pause.outcome != 'skipped'")
    expect(workflow).toContain('Resume a pause this workflow left behind')
    expect(workflow).toContain("steps.dedup.outputs.skip == 'true'")
    expect(workflow).toContain('load_pause_state')
    expect(workflow).toContain('PERMISSION_COMMENT_PATHS=/tmp/pause-comments.json')
    expect(workflow).toContain('Could not record the finished Claude review')
    expect(workflow).toContain('Count only a new marker')
    expect(workflow).toContain('grep -Fq "$marker" /tmp/finished-comments.json')
    expect(workflow).toContain('Could not ask CodeRabbit to review')
    expect(workflow).toContain('fetch_to /tmp/resume-comment-edits.json')
    expect(workflow).toContain('fetch_to /tmp/leftover-comment-edits.json')
    expect(workflow).not.toContain('comments.map((comment) => comment?.user?.login)')
    const pauseStep = workflow.slice(
      workflow.indexOf('Pause CodeRabbit for the Claude review'),
      workflow.indexOf('Skip if CodeRabbit is still reviewing this head')
    )
    expect(pauseStep.lastIndexOf('echo "resume=true" >> "$GITHUB_OUTPUT"')).toBeGreaterThan(-1)
    expect(pauseStep.lastIndexOf('echo "resume=true" >> "$GITHUB_OUTPUT"')).toBeLessThan(
      pauseStep.indexOf("-f body='@coderabbitai pause'")
    )
    expect(workflow).not.toContain(
      'ISSUE_COMMENTS_PATH=/tmp/resume-comments.json node scripts/coderabbit-limit.mjs --paused'
    )
    expect(workflow).not.toContain(
      'ISSUE_COMMENTS_PATH=/tmp/resume-comments.json node "$RUNNER_TEMP/coderabbit-limit.mjs" --paused'
    )
  })
})

describe('codeRabbitReviewsPaused', () => {
  it('treats a CodeRabbit pause check or pause comment as paused', () => {
    expect(
      checkIndicatesPausedReview({
        name: 'CodeRabbit',
        app: { slug: 'coderabbitai' },
        output: { title: 'Review paused' }
      })
    ).toBe(true)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: '## Reviews paused'
      })
    ).toBe(true)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews have been paused. Since the PR already has the required approvals.'
      })
    ).toBe(true)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: 'The walkthrough says reviews paused after five commits.'
      })
    ).toBe(false)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: 'Reviews paused because the rate limit was reached.'
      })
    ).toBe(false)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: 'The walkthrough says reviews have been paused after the command.'
      })
    ).toBe(false)
    expect(
      commentIndicatesPausedReview({
        user: { login: 'coderabbitai[bot]' },
        body: '> Reviews have been paused'
      })
    ).toBe(true)
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: []
      })
    ).toBe(false)
  })

  it('keeps an earlier pause when a later rate-limit notice hides it', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              },
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            updated_at: '2026-12-24T02:00:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(true)
    expect(
      codeRabbitConfirmsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              },
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            updated_at: '2026-12-24T02:00:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(true)
  })

  it('treats a resume command after an old pause check as not paused', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          },
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(false)
    expect(
      codeRabbitConfirmsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          },
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Review limit reached'
          }
        ]
      })
    ).toBe(false)
  })

  it('does not let a pause command confirm the pause', () => {
    expect(
      codeRabbitConfirmsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            created_at: '2026-12-24T02:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai resume'
          },
          {
            id: 3,
            created_at: '2026-12-24T03:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          }
        ]
      })
    ).toBe(false)
  })

  it('ignores a pause command from an account with no repository role', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [],
        comments: [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'outsider' },
            author_association: 'NONE',
            body: '@coderabbitai pause'
          }
        ]
      })
    ).toBe(false)
  })

  it('keeps a pause command when the summary was replaced and this head has no pause check', () => {
    const input = {
      checks: [
        {
          check_runs: [
            {
              id: 2,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T02:00:00Z',
              output: { title: 'Review rate limited' }
            }
          ]
        }
      ],
      comments: [
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'lejio' },
          author_association: 'CONTRIBUTOR',
          permission: 'admin',
          body: '@coderabbitai pause'
        },
        {
          id: 3,
          updated_at: '2026-12-24T02:01:00Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\n## Review limit reached'
        }
      ]
    }
    expect(codeRabbitReviewsPaused(input)).toBe(true)
    expect(codeRabbitConfirmsPaused(input)).toBe(false)
  })

  it('treats a later CodeRabbit summary that is not paused as resumed', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 2,
            updated_at: '2026-12-24T02:00:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Walkthrough'
          }
        ]
      })
    ).toBe(false)
  })

  it('keeps the pause when a later finished check arrives and the summary still says paused', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 1,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T01:00:00Z',
                output: { title: 'Review paused' }
              },
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review completed' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Reviews paused'
          }
        ]
      })
    ).toBe(true)
  })

  it('treats a current pause comment as paused even if the latest check is the rate limit', () => {
    expect(
      codeRabbitReviewsPaused({
        checks: [
          {
            check_runs: [
              {
                id: 2,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:00:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments: [
          {
            id: 3,
            updated_at: '2026-12-24T02:01:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '## Reviews paused'
          }
        ]
      })
    ).toBe(true)
  })

  it('skips Claude when CodeRabbit is still reviewing the head', () => {
    expect(
      codeRabbitBusyHead({
        sha: 'abc',
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                head_sha: 'abc',
                status: 'in_progress'
              }
            ]
          }
        ],
        reviews: []
      })
    ).toEqual({ skip: true, reason: 'CodeRabbit is still reviewing abc' })
    expect(
      codeRabbitBusyHead({
        sha: 'abc',
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                head_sha: 'abc',
                status: 'completed',
                conclusion: 'success',
                output: { title: 'Review completed' }
              }
            ]
          }
        ],
        reviews: []
      })
    ).toEqual({ skip: true, reason: 'CodeRabbit already reviewed abc' })
    expect(
      codeRabbitBusyHead({
        sha: 'abc',
        checks: [
          {
            check_runs: [
              {
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                head_sha: 'abc',
                status: 'completed',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        reviews: []
      })
    ).toEqual({ skip: false, reason: 'CodeRabbit is not reviewing abc' })
  })

  it('does not treat the resume command as CodeRabbit acknowledgement', () => {
    const checks = [
      {
        check_runs: [
          {
            id: 1,
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            completed_at: '2026-12-24T01:00:00Z',
            output: { title: 'Review paused' }
          }
        ]
      }
    ]
    const comments = [
      {
        id: 2,
        created_at: '2026-12-24T02:00:00Z',
        user: { login: 'github-actions[bot]' },
        body: '@coderabbitai resume'
      },
      {
        id: 3,
        updated_at: '2026-12-24T01:30:00Z',
        user: { login: 'coderabbitai[bot]' },
        body: '<!-- summarize by coderabbit -->\n## Review limit reached'
      }
    ]
    expect(codeRabbitReviewsPaused({ checks, comments })).toBe(false)
    expect(codeRabbitAcknowledgedResume({ checks, comments })).toBe(false)
    expect(
      codeRabbitAcknowledgedResume({
        checks,
        comments: [
          ...comments,
          {
            id: 4,
            created_at: '2026-12-24T02:00:30Z',
            updated_at: '2026-12-24T02:00:30Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\n## Reviews paused'
          }
        ],
        edits: [
          {
            id: 5,
            editedAt: '2026-12-24T02:01:00Z',
            diff: '- [x] Resume reviews',
            login: 'coderabbitai[bot]',
            body: '<!-- summarize by coderabbit -->',
            summary: true
          }
        ]
      })
    ).toBe(true)
    expect(
      codeRabbitAcknowledgedResume({
        checks: [
          {
            check_runs: [
              ...checks[0].check_runs,
              {
                id: 4,
                name: 'CodeRabbit',
                app: { slug: 'coderabbitai' },
                completed_at: '2026-12-24T02:01:00Z',
                output: { title: 'Review rate limited' }
              }
            ]
          }
        ],
        comments
      })
    ).toBe(true)
  })

  it('does not acknowledge a resume when a later pause is still confirmed', () => {
    const input = {
      checks: [
        {
          check_runs: [
            {
              id: 3,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T02:01:00Z',
              output: { title: 'Review paused' }
            },
            {
              id: 4,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              completed_at: '2026-12-24T02:02:00Z',
              output: { title: 'Review rate limited' }
            },
            {
              id: 5,
              name: 'CodeRabbit',
              app: { slug: 'coderabbitai' },
              status: 'completed',
              conclusion: 'success',
              completed_at: '2026-12-24T02:03:00Z',
              output: { title: 'Review completed' }
            }
          ]
        }
      ],
      comments: [
        {
          id: 2,
          created_at: '2026-12-24T02:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai resume'
        },
        {
          id: 6,
          updated_at: '2026-12-24T02:02:30Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\n## Review limit reached'
        }
      ]
    }
    expect(codeRabbitConfirmsPaused(input)).toBe(true)
    expect(codeRabbitAcknowledgedResume(input)).toBe(false)
  })

  it('trusts a pause from a repository admin reported as CONTRIBUTOR', () => {
    expect(
      isTrustedPauseAuthor({
        user: { login: 'lejio' },
        author_association: 'CONTRIBUTOR',
        permission: 'admin'
      })
    ).toBe(true)
    expect(
      isTrustedPauseAuthor({
        user: { login: 'lejio' },
        author_association: 'CONTRIBUTOR'
      })
    ).toBe(false)
  })

  it('does not let the workflow own a pause after a person also paused', () => {
    expect(
      workflowOwnsPause([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        },
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@coderabbitai pause'
        }
      ])
    ).toBe(false)
    expect(
      workflowOwnsPause([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        }
      ])
    ).toBe(true)
  })

  it('does not keep a person pause after the Resume reviews box is checked', () => {
    expect(
      workflowOwnsPause(
        [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          }
        ],
        [{
          id: 2,
          editedAt: '2026-12-24T02:00:00Z',
          diff: '- [x] ▶️ Resume reviews',
          login: 'coderabbitai[bot]',
          body: '<!-- summarize by coderabbit.ai -->',
          summary: true
        }]
      )
    ).toBe(false)
    expect(
      codeRabbitReviewsPaused({
        checks: [],
        comments: [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          }
        ],
        edits: [{
          id: 2,
          editedAt: '2026-12-24T02:00:00Z',
          diff: '- [x] ▶️ Resume reviews',
          login: 'coderabbitai[bot]',
          body: '<!-- summarize by coderabbit.ai -->',
          summary: true
        }]
      })
    ).toBe(false)
    expect(
      workflowOwnsPause(
        [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          },
          {
            id: 3,
            created_at: '2026-12-24T03:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          }
        ],
        [{
          id: 2,
          editedAt: '2026-12-24T02:00:00Z',
          diff: '- [x] ▶️ Resume reviews',
          login: 'coderabbitai[bot]',
          body: '<!-- summarize by coderabbit.ai -->',
          summary: true
        }]
      )
    ).toBe(true)
    expect(
      workflowOwnsPause(
        [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'github-actions[bot]' },
            body: '@coderabbitai pause'
          }
        ],
        [{
          id: 2,
          editedAt: '2026-12-24T02:00:00Z',
          diff: '- [x] ▶️ Resume reviews',
          login: 'lejio',
          body: 'ordinary comment',
          summary: false
        }]
      )
    ).toBe(true)
  })

  it('treats a missing collaborator as no access and a failed lookup as unreadable', () => {
    expect(permissionFromGhResult({ status: 0, stdout: 'write\n', stderr: '' })).toEqual({
      ok: true,
      permission: 'write'
    })
    expect(permissionFromGhResult({ status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' })).toEqual({
      ok: true,
      permission: ''
    })
    expect(permissionFromGhResult({ status: 1, stdout: '', stderr: 'gh: HTTP 502' })).toEqual({
      ok: false,
      permission: ''
    })
    expect(permissionFromGhResult({ status: null, stdout: '', stderr: '' })).toEqual({
      ok: false,
      permission: ''
    })
    expect(
      unreadablePauseCommandAuthors(
        [
          {
            user: { login: 'lejio' },
            body: '@coderabbitai pause'
          }
        ],
        ['lejio']
      )
    ).toEqual(['lejio'])
    expect(
      unreadablePauseCommandAuthors(
        [
          {
            user: { login: 'outsider' },
            body: 'hello'
          }
        ],
        ['outsider']
      )
    ).toEqual([])
  })

  it('writes every comment author, including the last one and a thread-only reply', () => {
    const logins = permissionLogins(
      [{ user: { login: 'coderabbitai[bot]' } }, { user: { login: 'github-actions[bot]' } }],
      [{ user: 'lejio' }]
    )
    expect(logins).toEqual(['coderabbitai[bot]', 'github-actions[bot]', 'lejio'])
    expect(permissionLoginFile(logins).endsWith('\n')).toBe(true)
    expect(permissionLoginFile(logins).trimEnd().split('\n').at(-1)).toBe('lejio')
  })

  it('keeps the parent comment author when reading checkbox edits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coderabbit-edits-'))
    const path = join(dir, 'edits.json')
    writeFileSync(
      path,
      JSON.stringify([
        {
          data: {
            repository: {
              pullRequest: {
                comments: {
                  nodes: [
                    {
                      author: { login: 'coderabbitai[bot]' },
                      body: '<!-- summarize by coderabbit.ai -->',
                      userContentEdits: {
                        nodes: [{ editedAt: '2026-12-24T02:00:00Z', diff: '- [x] Resume reviews' }]
                      }
                    },
                    {
                      author: { login: 'lejio' },
                      body: 'ordinary comment\n- [x] Resume reviews',
                      userContentEdits: {
                        nodes: [{ editedAt: '2026-12-24T02:01:00Z', diff: '- [x] Resume reviews' }]
                      }
                    }
                  ]
                }
              }
            }
          }
        }
      ])
    )
    expect(readCommentEdits(path)).toEqual([
      {
        id: 0,
        editedAt: '2026-12-24T02:00:00Z',
        diff: '- [x] Resume reviews',
        login: 'coderabbitai[bot]',
        body: '<!-- summarize by coderabbit.ai -->',
        summary: true
      },
      {
        id: 1000,
        editedAt: '2026-12-24T02:01:00Z',
        diff: '- [x] Resume reviews',
        login: 'lejio',
        body: 'ordinary comment\n- [x] Resume reviews',
        summary: false
      }
    ])
  })

  it('ignores a pause title from another app', () => {
    expect(
      checkIndicatesPausedReview({
        name: 'CodeRabbit',
        app: { slug: 'other-app' },
        output: { title: 'Review paused' }
      })
    ).toBe(false)
  })

  it('treats a pause or resume command with trailing text or different case as that command', () => {
    expect(
      workflowOwnsPause([
        {
          id: 1,
          created_at: '2026-12-24T01:00:00Z',
          user: { login: 'github-actions[bot]' },
          body: '@coderabbitai pause'
        },
        {
          id: 2,
          created_at: '2026-12-24T01:05:00Z',
          user: { login: 'lejio' },
          permission: 'admin',
          body: '@Coderabbitai Pause while I rebase'
        }
      ])
    ).toBe(false)
    expect(
      codeRabbitReviewsPaused({
        checks: [],
        comments: [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause while I rebase'
          },
          {
            id: 2,
            created_at: '2026-12-24T01:10:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai resume after the rebase'
          }
        ]
      })
    ).toBe(false)
    expect(
      unreadablePauseCommandAuthors(
        [
          {
            user: { login: 'lejio' },
            body: '@coderabbitai pause while I rebase'
          }
        ],
        ['lejio']
      )
    ).toEqual(['lejio'])
  })

  it('does not treat an in-progress summary or a chat reply as a resume', () => {
    const workflowPause = {
      id: 1,
      created_at: '2026-12-24T01:00:00Z',
      updated_at: '2026-12-24T01:00:00Z',
      user: { login: 'github-actions[bot]' },
      body: '@coderabbitai pause'
    }
    const pausedSummary = {
      id: 2,
      created_at: '2026-12-24T01:01:00Z',
      updated_at: '2026-12-24T01:01:00Z',
      user: { login: 'coderabbitai[bot]' },
      body: '<!-- summarize by coderabbit -->\n## Reviews paused'
    }
    expect(
      workflowOwnsPause([
        workflowPause,
        pausedSummary,
        {
          id: 3,
          created_at: '2026-12-24T01:10:00Z',
          updated_at: '2026-12-24T01:10:00Z',
          user: { login: 'coderabbitai[bot]' },
          body: '<!-- summarize by coderabbit -->\nCurrently processing new changes'
        }
      ])
    ).toBe(true)
    expect(
      codeRabbitReviewsPaused({
        checks: [],
        comments: [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          },
          pausedSummary,
          {
            id: 3,
            created_at: '2026-12-24T01:10:00Z',
            updated_at: '2026-12-24T01:10:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: '<!-- summarize by coderabbit -->\nCurrently processing new changes'
          }
        ]
      })
    ).toBe(true)
    expect(
      codeRabbitReviewsPaused({
        checks: [],
        comments: [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          },
          {
            id: 2,
            created_at: '2026-12-24T01:05:00Z',
            updated_at: '2026-12-24T01:05:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: 'I will check again once reviews have resumed.'
          }
        ]
      })
    ).toBe(true)
    expect(
      codeRabbitReviewsPaused({
        checks: [],
        comments: [
          {
            id: 1,
            created_at: '2026-12-24T01:00:00Z',
            user: { login: 'lejio' },
            permission: 'admin',
            body: '@coderabbitai pause'
          },
          {
            id: 2,
            created_at: '2026-12-24T01:05:00Z',
            updated_at: '2026-12-24T01:05:00Z',
            user: { login: 'coderabbitai[bot]' },
            body: 'Reviews have resumed'
          }
        ]
      })
    ).toBe(false)
  })

  it('ages fallback failures out after an hour', () => {
    const now = Date.parse('2026-12-24T03:00:00Z')
    expect(
      fallbackFailureCount(
        [
          {
            created_at: '2026-12-24T01:30:00Z',
            user: { login: 'github-actions[bot]' },
            body: fallbackFailureMarker('abc123', 'def456')
          },
          {
            created_at: '2026-12-24T02:30:00Z',
            user: { login: 'github-actions[bot]' },
            body: fallbackFailureMarker('abc123', 'def456')
          }
        ],
        'abc123',
        'def456',
        now
      )
    ).toBe(1)
  })
})
