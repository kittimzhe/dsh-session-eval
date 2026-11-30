import { describe, expect, it } from 'vitest'
import { adaptEvents, computeMetrics } from '../src/metrics.ts'
import { gradeSession, DEFAULT_GRADE_BANDS } from '../src/grade.ts'
import { compareSessions, formatDimensionChange } from '../src/trend.ts'
import type { EvalEvent } from '../src/types.ts'

/** Canonical session-event row: payload under `data` (assistant text in `data.message.content`). */
function row(seq: number, type: string, data: Record<string, unknown>, time = seq * 100): Record<string, unknown> {
  return { type, seq, time, data }
}

function assistantRow(seq: number, text: string, time = seq * 100): Record<string, unknown> {
  return row(seq, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } }, time)
}

function userRow(seq: number, time = seq * 100): Record<string, unknown> {
  return row(seq, 'user/message', { content: [{ type: 'text', text: 'question' }] }, time)
}

function toolCallRow(seq: number, name: string, time = seq * 100): Record<string, unknown> {
  return row(seq, 'tool/call', { callId: `c${seq}`, name }, time)
}

function toolResultRow(seq: number, isError = false, time = seq * 100): Record<string, unknown> {
  return row(seq, 'tool/result', { message: { role: 'tool', content: [{ type: 'text', text: 'ok' }], isError } }, time)
}

/** A clean turn: interjection → tool → answer. */
function goodTurn(base: number): Record<string, unknown>[] {
  return [userRow(base), assistantRow(base + 1, 'Let me check.'), toolCallRow(base + 2, 'read'), toolResultRow(base + 3), assistantRow(base + 4, 'Per policy P-204: refunds are available within 30 days of purchase. Verified against the retrieved document.')]
}

/** The wrong path: full answer first, evidence fetched afterwards. */
function regressionTurn(base: number): Record<string, unknown>[] {
  return [userRow(base), assistantRow(base + 1, 'Per policy P-204: refunds are available within 30 days of purchase.'), toolCallRow(base + 2, 'read'), toolResultRow(base + 3), assistantRow(base + 4, 'Confirmed.')]
}

describe('adaptEvents — canonical data envelope', () => {
  it('reads isError and tool names from data.message / data.name', () => {
    const events = adaptEvents([
      toolCallRow(1, 'bash'),
      toolResultRow(2, true),
    ])
    expect(events[0]).toMatchObject({ kind: 'tool_call', tool: 'bash' })
    expect(events[1]).toMatchObject({ kind: 'tool_result', isError: true })
  })

  it('extracts assistant textLength from string and block content', () => {
    const events = adaptEvents([
      assistantRow(1, 'hello world'),
      row(2, 'assistant/message', { message: { role: 'assistant', content: 'plain string' } }),
      row(3, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking...' }, { type: 'text', text: 'visible' }, { type: 'tool-call', name: 'bash' }] } }),
    ])
    expect(events[0]?.textLength).toBe(11)
    expect(events[1]?.textLength).toBe(12)
    expect(events[2]?.textLength).toBe(7)
  })

  it('keeps the legacy top-level message envelope working', () => {
    const events = adaptEvents([
      { type: 'tool/result', seq: 1, time: 100, message: { tool: 'bash', isError: true } },
      { type: 'assistant/message', seq: 2, time: 200, message: { role: 'assistant', content: [{ type: 'text', text: 'abc' }] } },
    ])
    expect(events[0]).toMatchObject({ kind: 'tool_result', isError: true, tool: 'bash' })
    expect(events[1]?.textLength).toBe(3)
  })

  it('marks unreadable assistant content undefined instead of guessing', () => {
    const events = adaptEvents([
      row(1, 'assistant/message', { message: { role: 'assistant' } }),
      row(2, 'assistant/message', { message: { role: 'assistant', content: { odd: 'shape' } } }),
    ])
    expect(events[0]?.textLength).toBeUndefined()
    expect(events[1]?.textLength).toBeUndefined()
  })
})

describe('computeMetrics — evidence order accounting', () => {
  it('counts answer-before-evidence turns but not error-only evidence', () => {
    const m = computeMetrics('s', adaptEvents([
      ...goodTurn(1),
      ...regressionTurn(10),
      // tool result errored → not evidence; the early answer cannot count against it
      ...[userRow(20), assistantRow(21, 'Definitely maybe.'), toolCallRow(22, 'read'), toolResultRow(23, true), assistantRow(24, 'I could not verify.')],
    ]))
    expect(m.evidenceTurns).toBe(2)
    expect(m.answerBeforeEvidence).toBe(1)
    expect(m.answerBeforeEvidenceRate).toBeCloseTo(0.5)
  })

  it('excludes turns without tools or without assistant messages', () => {
    const m = computeMetrics('s', adaptEvents([
      ...goodTurn(1),
      // assistant but no tools
      ...[userRow(10), assistantRow(11, 'No tools here, just talking.')],
      // tools but no assistant message
      ...[userRow(20), toolCallRow(21, 'read'), toolResultRow(22)],
    ]))
    expect(m.evidenceTurns).toBe(1)
    expect(m.answerBeforeEvidence).toBe(0)
  })

  it('breaks answer-message ties toward the later message', () => {
    const m = computeMetrics('s', adaptEvents([
      // both messages 10 chars; the later one is the answer and follows evidence
      ...[userRow(1), assistantRow(2, '0123456789'), toolCallRow(3, 'read'), toolResultRow(4), assistantRow(5, '9876543210')],
    ]))
    expect(m.evidenceTurns).toBe(1)
    expect(m.answerBeforeEvidence).toBe(0)
  })

  it('ignores events before the first user message', () => {
    const m = computeMetrics('s', adaptEvents([assistantRow(1, 'preflight chatter'), toolCallRow(2, 'read'), toolResultRow(3), ...goodTurn(10)]))
    expect(m.evidenceTurns).toBe(1)
    expect(m.answerBeforeEvidence).toBe(0)
  })

  it('counts fully-unreadable turns separately without grading them', () => {
    const m = computeMetrics('s', adaptEvents([
      ...goodTurn(1),
      ...[userRow(10), row(11, 'assistant/message', { message: { role: 'assistant' } }), toolCallRow(12, 'read'), toolResultRow(13)],
    ]))
    expect(m.evidenceTurns).toBe(1)
    expect(m.evidenceUnreadableTurns).toBe(1)
  })
})

describe('gradeSession — Evidence order dimension', () => {
  const find = (card: ReturnType<typeof gradeSession>, name: string) => card.dimensions.find((d) => d.dimension === name)

  it('grades a retrieve-then-answer session A', () => {
    const card = gradeSession(computeMetrics('s', adaptEvents([...goodTurn(1), ...goodTurn(10), ...goodTurn(20)])))
    expect(find(card, 'Evidence order')).toMatchObject({ grade: 'A', detail: '0/3 turns answered before evidence (0.0%)' })
    expect(card.overall).toBe('A')
  })

  it('grades an answer-then-retrieve session E while every aggregate dimension stays A', () => {
    const card = gradeSession(computeMetrics('s', adaptEvents([...regressionTurn(1), ...regressionTurn(10), ...regressionTurn(20)])))
    expect(find(card, 'Reliability')?.grade).toBe('A')
    expect(find(card, 'Re-ask')?.grade).toBe('A')
    expect(find(card, 'Tool load')?.grade).toBe('A')
    expect(find(card, 'Evidence order')).toMatchObject({ grade: 'E', detail: '3/3 turns answered before evidence (100.0%)' })
    expect(card.overall).toBe('E')
  })

  it('band boundaries follow the documented defaults', () => {
    const band = (rate: number) => {
      const events: EvalEvent[] = []
      let seq = 0
      const turns = 10
      const bad = Math.round(rate * turns)
      for (let t = 0; t < turns; t += 1) {
        events.push({ seq: ++seq, time: seq * 100, kind: 'user' })
        if (t < bad) events.push({ seq: ++seq, time: seq * 100, kind: 'assistant', textLength: 50 })
        events.push({ seq: ++seq, time: seq * 100, kind: 'tool_call', tool: 'read' })
        events.push({ seq: ++seq, time: seq * 100, kind: 'tool_result', isError: false })
        if (t >= bad) events.push({ seq: ++seq, time: seq * 100, kind: 'assistant', textLength: 50 })
      }
      return gradeSession(computeMetrics('s', events)).dimensions.find((d) => d.dimension === 'Evidence order')?.grade
    }
    expect(band(0.1)).toBe('A') // exactly 10% → A bound
    expect(band(0.3)).toBe('B')
    expect(band(0.5)).toBe('C')
    expect(band(0.7)).toBe('D')
    expect(band(0.8)).toBe('E')
    expect(DEFAULT_GRADE_BANDS.evidenceOrder).toEqual([0.10, 0.30, 0.50, 0.70])
  })

  it('is n/a with a note when no turn pairs answers with evidence', () => {
    const card = gradeSession(computeMetrics('s', adaptEvents([userRow(1), assistantRow(2, 'just talking')])))
    expect(find(card, 'Evidence order')?.grade).toBe('n/a')
    expect(card.notes.join(' ')).toContain('Evidence order is n/a')
  })

  it('notes excluded unreadable turns', () => {
    const card = gradeSession(computeMetrics('s', adaptEvents([
      ...goodTurn(1),
      ...[userRow(10), row(11, 'assistant/message', { message: { role: 'assistant' } }), toolCallRow(12, 'read'), toolResultRow(13)],
    ])))
    expect(card.notes.join(' ')).toContain('excluded 1 turn(s)')
  })
})

describe('the README story — same answers, same aggregates, divergent path', () => {
  it('two sessions with identical aggregate stats differ only in Evidence order', () => {
    const good = computeMetrics('good', adaptEvents([...goodTurn(1), ...goodTurn(10), ...goodTurn(20), ...goodTurn(30)]))
    const regression = computeMetrics('reg', adaptEvents([...regressionTurn(1), ...regressionTurn(10), ...regressionTurn(20), ...regressionTurn(30)]))
    // identical aggregates
    expect(regression.events).toBe(good.events)
    expect(regression.userTurns).toBe(good.userTurns)
    expect(regression.assistantMessages).toBe(good.assistantMessages)
    expect(regression.toolCalls).toBe(good.toolCalls)
    expect(regression.toolErrors).toBe(good.toolErrors)
    expect(regression.corrections).toBe(good.corrections)
    // identical final-answer text is fixed by construction (same strings)
    // only the path dimension diverges
    expect(regression.answerBeforeEvidenceRate).toBe(1)
    expect(good.answerBeforeEvidenceRate).toBe(0)
    const goodCard = gradeSession(good)
    const regCard = gradeSession(regression)
    expect(goodCard.overall).toBe('A')
    expect(regCard.overall).toBe('E')
  })
})

describe('compareSessions — Evidence order deltas', () => {
  it('flags regression when the answered-before-evidence rate jumps', () => {
    const before = computeMetrics('a', adaptEvents([...goodTurn(1), ...goodTurn(10), ...goodTurn(20), ...goodTurn(30)]))
    const after = computeMetrics('b', adaptEvents([...regressionTurn(1), ...regressionTurn(10), ...regressionTurn(20), ...regressionTurn(30)]))
    const report = compareSessions(before, after)
    const delta = report.deltas.find((d) => d.dimension === 'Evidence order')
    expect(delta).toMatchObject({ before: '0.0%', after: '100.0%', verdict: 'regressed' })
    expect(delta?.change).toBeCloseTo(1)
    expect(report.overall).toBe('regressed')
  })

  it('treats a one-turn-in-ten shift as flat (noise band)', () => {
    const events = (bad: number) => {
      const rows: Record<string, unknown>[] = []
      let seq = 0
      for (let t = 0; t < 10; t += 1) {
        rows.push(userRow(++seq))
        if (t < bad) rows.push(assistantRow(++seq, 'early guess'))
        rows.push(toolCallRow(++seq, 'read'))
        rows.push(toolResultRow(++seq))
        if (t >= bad) rows.push(assistantRow(++seq, 'grounded answer'))
      }
      return adaptEvents(rows)
    }
    const report = compareSessions(computeMetrics('a', events(1)), computeMetrics('b', events(2)))
    expect(report.deltas.find((d) => d.dimension === 'Evidence order')?.verdict).toBe('flat')
  })

  it('skips the dimension when one side is a pre-0.6.0 record without the field', () => {
    const legacy = computeMetrics('a', adaptEvents([...goodTurn(1), ...goodTurn(10)]))
    const { answerBeforeEvidenceRate, ...stripped } = legacy
    expect((stripped as Record<string, unknown>).answerBeforeEvidenceRate).toBeUndefined()
    const fresh = computeMetrics('b', adaptEvents([...regressionTurn(1), ...regressionTurn(10)]))
    const report = compareSessions(stripped as never, fresh)
    expect(report.deltas.find((d) => d.dimension === 'Evidence order')).toBeUndefined()
    expect(report.deltas.find((d) => d.dimension === 'Reliability')).toBeDefined()
  })
})

describe('formatDimensionChange — Evidence order', () => {
  it('formats the rate dimension in signed percentage points', () => {
    expect(formatDimensionChange('Evidence order', -0.5)).toBe('-50.0pp')
    expect(formatDimensionChange('Evidence order', 0.1)).toBe('+10.0pp')
    expect(formatDimensionChange('Evidence order', 0)).toBe('±0.0pp')
  })
})
