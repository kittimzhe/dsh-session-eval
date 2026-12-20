import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { adaptEvents, computeMetrics } from '../src/metrics.ts'
import { gradeSession } from '../src/grade.ts'
import type { GradeCard } from '../src/types.ts'

/**
 * The skipped-lookup companion case (2026-12-20, cross-check with agent-inspect).
 *
 * `fixtures/skipped-lookup.jsonl` is a minimal synthetic v4 session: the user
 * asks a refund-policy question and nudges the agent to check the policy file
 * first; the agent answers correctly from memory with zero tool calls.
 *
 * This test locks in the *current* behavior — the three tool-activity
 * dimensions are `n/a`, so Overall rides on Re-ask alone and the session
 * grades A even though the required lookup never happened. That gap is
 * documented in the fixture's companion experiment and is the argument for a
 * declarative required-tool gate alongside answer scoring (agent-inspect's
 * `tools.required` contract fails this exact session:
 * "Required tool retrieve_policy did not appear."). If a future dimension
 * grades missing-required-tool activity directly, update this test to assert
 * the new, stricter behavior.
 */

const fixturePath = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'fixtures', 'skipped-lookup.jsonl')

function loadFixture(): { header: Record<string, unknown>; events: unknown[] } {
  const lines = readFileSync(fixturePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  const [header, ...events] = lines
  return { header: header!, events }
}

function gradeFixture(): { card: GradeCard; toolCalls: number; evidenceTurns: number } {
  const { header, events } = loadFixture()
  const projected = adaptEvents(events)
  const metrics = computeMetrics(String(header.id), projected)
  const card = gradeSession(metrics)
  return { card, toolCalls: metrics.toolCalls, evidenceTurns: metrics.evidenceTurns }
}

describe('fixtures/skipped-lookup.jsonl — correct answer, required lookup never called', () => {
  it('is a canonical v4 session with two answered turns and zero tool calls', () => {
    const { header, events } = loadFixture()
    expect(header.type).toBe('session')
    expect(header.version).toBe(4)
    expect(events).toHaveLength(4)
    const projected = adaptEvents(events)
    expect(projected.filter((e) => e.kind === 'user')).toHaveLength(2)
    expect(projected.filter((e) => e.kind === 'assistant')).toHaveLength(2)
    expect(projected.filter((e) => e.kind === 'tool_call' || e.kind === 'tool_result')).toHaveLength(0)
  })

  it('grades Overall A today: every tool-activity dimension is n/a and only Re-ask counts', () => {
    const { card, toolCalls, evidenceTurns } = gradeFixture()
    expect(toolCalls).toBe(0)
    expect(evidenceTurns).toBe(0)
    const byDimension = new Map(card.dimensions.map((d) => [d.dimension, d.grade]))
    expect(byDimension.get('Reliability')).toBe('n/a')
    expect(byDimension.get('Re-ask')).toBe('A')
    expect(byDimension.get('Tool load')).toBe('n/a')
    expect(byDimension.get('Evidence order')).toBe('n/a')
    // The locked-in gap: a session that skipped its required lookup still grades A.
    expect(card.overall).toBe('A')
  })

  it('keeps the gap visible in notes rather than silently clean', () => {
    const { card } = gradeFixture()
    const notes = card.notes.join(' ')
    expect(notes).toContain('no tool calls')
    expect(notes).toContain('no turn paired an assistant answer with non-error tool evidence')
  })
})
