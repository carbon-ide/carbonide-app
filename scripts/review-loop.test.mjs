import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ACTIONS,
  claudeMayApply,
  cursorMayApply,
  decideReviewLoop,
  encodeLoopMarker,
  evaluateCheckVerdict,
  latestLoopState,
  parseJsonObject,
  parseLoopMarker,
  unresolvedClaudeReviewThreads,
  unresolvedCodeRabbitThreads
} from './review-loop.mjs'

const finishedCheck = {
  name: 'CodeRabbit',
  app: { slug: 'coderabbitai' },
  status: 'completed',
  conclusion: 'success',
  head_sha: 'abc123',
  output: { title: 'Finished' }
}

function loopComment(state, id = 1) {
  return {
    id,
    user: { login: 'github-actions[bot]' },
    created_at: `2026-12-24T00:00:0${id}Z`,
    body: `loop\n${encodeLoopMarker(state)}`
  }
}

describe('apply ownership', () => {
  it('lets Claude apply CodeRabbit comments and Cursor apply Claude comments', () => {
    expect(claudeMayApply('coderabbit')).toBe(true)
    expect(claudeMayApply('claude')).toBe(false)
    expect(cursorMayApply('claude')).toBe(true)
    expect(cursorMayApply('coderabbit')).toBe(false)
  })
})

describe('loop markers', () => {
  it('round-trips a marker from github-actions', () => {
    const state = { phase: 'claude-applied', fromSha: 'aaa', toSha: 'bbb', applied: [11] }
    expect(parseLoopMarker(`done\n${encodeLoopMarker(state)}`)).toEqual(state)
    expect(latestLoopState([loopComment(state)])).toMatchObject(state)
  })

  it('ignores a marker posted by someone else', () => {
    const state = { phase: 'claude-applied', fromSha: 'aaa', toSha: 'bbb', applied: [11] }
    expect(
      latestLoopState([
        { id: 1, user: { login: 'lejio' }, body: encodeLoopMarker(state) }
      ])
    ).toBeNull()
  })
})

describe('review threads', () => {
  const threads = [
    { id: 1, user: 'coderabbitai[bot]', body: 'fix this', isResolved: false },
    { id: 2, user: 'github-actions[bot]', body: 'claude finding', isResolved: false },
    {
      id: 3,
      user: 'github-actions[bot]',
      body: `done\n${encodeLoopMarker({ phase: 'claude-applied' })}`,
      isResolved: false
    },
    { id: 4, user: 'coderabbitai[bot]', body: 'already fixed', isResolved: true }
  ]

  it('separates unresolved CodeRabbit threads from Claude review threads', () => {
    expect(unresolvedCodeRabbitThreads(threads).map((thread) => thread.id)).toEqual([1])
    expect(unresolvedClaudeReviewThreads(threads).map((thread) => thread.id)).toEqual([2])
  })
})

describe('evaluateCheckVerdict', () => {
  it('passes only when every applied comment is fixed and the diff stayed in scope', () => {
    expect(
      evaluateCheckVerdict({
        appliedIds: [11, 12],
        verdict: {
          pass: true,
          extraChanges: false,
          applied: [
            { id: 11, fixed: true },
            { id: 12, fixed: true }
          ]
        }
      }).pass
    ).toBe(true)
  })

  it('fails when an applied comment was not fixed', () => {
    expect(
      evaluateCheckVerdict({
        appliedIds: [11],
        verdict: { pass: true, extraChanges: false, applied: [{ id: 11, fixed: false }] }
      })
    ).toMatchObject({ pass: false, reason: 'applied comment 11 was not confirmed fixed' })
  })

  it('fails when the checker reports an unrequested change', () => {
    expect(
      evaluateCheckVerdict({
        appliedIds: [11],
        verdict: {
          pass: true,
          extraChanges: true,
          applied: [{ id: 11, fixed: true }]
        }
      }).pass
    ).toBe(false)
  })
})

describe('decideReviewLoop', () => {
  const coderabbitThread = {
    id: 11,
    user: 'coderabbitai[bot]',
    body: 'rename this',
    isResolved: false
  }
  const claudeThread = {
    id: 22,
    user: 'github-actions[bot]',
    body: 'guard the null',
    isResolved: false
  }

  it('asks Claude to apply CodeRabbit comments after CodeRabbit finishes', () => {
    expect(
      decideReviewLoop({
        headSha: 'abc123',
        baseSha: 'base',
        comments: [],
        checks: [finishedCheck],
        reviews: [],
        threads: [coderabbitThread]
      })
    ).toMatchObject({
      action: ACTIONS.CLAUDE_APPLY_CODERABBIT,
      actor: 'claude'
    })
  })

  it('does not let Cursor apply CodeRabbit comments', () => {
    const decision = decideReviewLoop({
      headSha: 'abc123',
      baseSha: 'base',
      comments: [],
      checks: [finishedCheck],
      reviews: [],
      threads: [coderabbitThread]
    })
    expect(decision.actor).not.toBe('cursor')
    expect(decision.action).not.toBe(ACTIONS.CURSOR_APPLY_CLAUDE)
  })

  it('asks Cursor to check a Claude fix before the fix is done', () => {
    expect(
      decideReviewLoop({
        headSha: 'fix456',
        baseSha: 'base',
        comments: [
          loopComment({
            phase: 'claude-applied',
            fromSha: 'abc123',
            toSha: 'fix456',
            applied: [11]
          })
        ],
        checks: [],
        reviews: [],
        threads: [coderabbitThread]
      })
    ).toMatchObject({
      action: ACTIONS.CURSOR_CHECK_CLAUDE_FIX,
      actor: 'cursor'
    })
  })

  it('sends a failed Claude fix back to Claude', () => {
    expect(
      decideReviewLoop({
        headSha: 'fix456',
        baseSha: 'base',
        comments: [
          loopComment(
            { phase: 'claude-applied', fromSha: 'abc123', toSha: 'fix456', applied: [11] },
            1
          ),
          loopComment(
            { phase: 'cursor-check-failed', fromSha: 'abc123', toSha: 'fix456', applied: [11] },
            2
          )
        ],
        checks: [],
        reviews: [],
        threads: [coderabbitThread]
      })
    ).toMatchObject({
      action: ACTIONS.CLAUDE_APPLY_CODERABBIT,
      actor: 'claude'
    })
  })

  it('waits for the next review after the Claude fix check passes', () => {
    expect(
      decideReviewLoop({
        headSha: 'fix456',
        baseSha: 'base',
        comments: [
          loopComment(
            { phase: 'cursor-check-passed', fromSha: 'abc123', toSha: 'fix456', applied: [11] },
            1
          )
        ],
        checks: [],
        reviews: [],
        threads: []
      })
    ).toMatchObject({ action: ACTIONS.AWAIT_NEXT_REVIEW })
  })

  it('asks Cursor to apply Claude fallback comments', () => {
    expect(
      decideReviewLoop({
        headSha: 'abc123',
        baseSha: 'base',
        comments: [
          {
            id: 9,
            user: { login: 'github-actions[bot]' },
            body: 'Claude fallback review finished\n<!-- claude-review-fallback:abc123:base -->'
          }
        ],
        checks: [
          {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            output: { title: 'Review rate limited' }
          }
        ],
        reviews: [],
        threads: [claudeThread]
      })
    ).toMatchObject({
      action: ACTIONS.CURSOR_APPLY_CLAUDE,
      actor: 'cursor'
    })
  })

  it('asks Claude to check a Cursor fix of Claude comments', () => {
    expect(
      decideReviewLoop({
        headSha: 'fix789',
        baseSha: 'base',
        comments: [
          loopComment({
            phase: 'cursor-applied',
            fromSha: 'abc123',
            toSha: 'fix789',
            applied: [22]
          })
        ],
        checks: [],
        reviews: [],
        threads: [claudeThread]
      })
    ).toMatchObject({
      action: ACTIONS.CLAUDE_CHECK_CURSOR_FIX,
      actor: 'claude'
    })
  })

  it('sends a failed Cursor fix back to Cursor', () => {
    expect(
      decideReviewLoop({
        headSha: 'fix789',
        baseSha: 'base',
        comments: [
          loopComment(
            { phase: 'cursor-applied', fromSha: 'abc123', toSha: 'fix789', applied: [22] },
            1
          ),
          loopComment(
            { phase: 'claude-check-failed', fromSha: 'abc123', toSha: 'fix789', applied: [22] },
            2
          )
        ],
        checks: [],
        reviews: [],
        threads: [claudeThread]
      })
    ).toMatchObject({
      action: ACTIONS.CURSOR_APPLY_CLAUDE,
      actor: 'cursor'
    })
  })

  it('does not start a loop action from a manual dispatch', () => {
    expect(
      decideReviewLoop({
        eventName: 'workflow_dispatch',
        payload: { sender: { login: 'lejio' }, inputs: { pr_number: 15 } },
        headSha: 'abc123',
        baseSha: 'base',
        comments: [],
        checks: [finishedCheck],
        reviews: [],
        threads: [coderabbitThread]
      }).action
    ).toBe(ACTIONS.IDLE)
  })

  it('does not apply comments while CodeRabbit is still reviewing', () => {
    expect(
      decideReviewLoop({
        headSha: 'abc123',
        baseSha: 'base',
        comments: [],
        checks: [
          {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            status: 'in_progress',
            head_sha: 'abc123'
          }
        ],
        reviews: [],
        threads: [coderabbitThread]
      }).action
    ).toBe(ACTIONS.IDLE)
  })

  it('does not apply comments while CodeRabbit is paused for a Claude review', () => {
    expect(
      decideReviewLoop({
        headSha: 'abc123',
        baseSha: 'base',
        comments: [
          {
            id: 4,
            user: { login: 'coderabbitai[bot]' },
            body: '## Reviews paused'
          }
        ],
        checks: [
          {
            name: 'CodeRabbit',
            app: { slug: 'coderabbitai' },
            output: { title: 'Review paused' }
          }
        ],
        reviews: [],
        threads: [coderabbitThread]
      }).action
    ).toBe(ACTIONS.IDLE)
  })
})

describe('parseJsonObject', () => {
  it('reads a JSON object out of surrounding agent text', () => {
    expect(parseJsonObject('note\n{"pass":true,"extraChanges":false}\n')).toEqual({
      pass: true,
      extraChanges: false
    })
  })
})

describe('review loop workflow', () => {
  it('pins Claude to Opus 5.6 medium and keeps Cursor off CodeRabbit applies', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../.github/workflows/review-loop.yml', import.meta.url)),
      'utf8'
    )
    expect(workflow).toContain('--model claude-opus-5-6 --effort medium')
    expect(workflow).toContain('claude_apply_coderabbit')
    expect(workflow).toContain('cursor_check_claude_fix')
    expect(workflow).toContain('cursor_apply_claude')
    expect(workflow).toContain('claude_check_cursor_fix')
    expect(workflow).toContain('A manual workflow dispatch does not start the loop')
    expect(workflow).toContain('CURSOR_API_KEY')
    expect(workflow).toContain('Do not merge')
    expect(workflow).toContain('Save the trusted loop scripts')
    expect(workflow).toContain('ref: ${{ github.event.repository.default_branch }}')
    expect(workflow).not.toContain('cursor_apply_coderabbit')
  })

  it('starts Cursor apply only after the Claude fallback review finishes', () => {
    const fallback = readFileSync(
      fileURLToPath(new URL('../.github/workflows/claude-review-fallback.yml', import.meta.url)),
      'utf8'
    )
    expect(fallback).toContain('gh workflow run review-loop.yml')
    expect(fallback).toContain('Cursor reads each line comment')
    expect(fallback).toContain("-f body='@coderabbitai pause'")
    expect(fallback).toContain('A manual dispatch does not start a review')
    expect(fallback).toContain('--model claude-opus-5-6 --effort max')
  })
})
