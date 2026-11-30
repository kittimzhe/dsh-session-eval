/**
 * Deterministic metric extraction over projected session events.
 *
 * @module dsh-session-eval/metrics
 */
import type { EvalEvent, EvalEventKind, SessionMetrics } from './types.ts'

/** Count a correction signal for every extra user message inside a consecutive-user run. */
function countCorrections(events: readonly EvalEvent[]): number {
  let corrections = 0
  let runLength = 0
  for (const event of events) {
    if (event.kind === 'user') {
      runLength += 1
      if (runLength >= 2) corrections += 1
    } else {
      runLength = 0
    }
  }
  return corrections
}

/** Compute the deterministic metric set for one session. */
export function computeMetrics(sessionId: string, events: readonly EvalEvent[]): SessionMetrics {
  const userTurns = events.filter((e) => e.kind === 'user').length
  const assistantMessages = events.filter((e) => e.kind === 'assistant').length
  const toolEvents = events.filter((e) => e.kind === 'tool_call')
  const toolResults = events.filter((e) => e.kind === 'tool_result')
  const toolCalls = Math.max(toolEvents.length, toolResults.length)
  const toolErrors = toolResults.filter((e) => e.isError === true).length
  const corrections = countCorrections(events)
  const evidence = countAnswerBeforeEvidence(events)
  const times = events.map((e) => e.time).filter((t) => Number.isFinite(t))
  const firstTime = times.length > 0 ? Math.min(...times) : null
  const lastTime = times.length > 0 ? Math.max(...times) : null

  return {
    sessionId,
    events: events.length,
    userTurns,
    assistantMessages,
    toolCalls,
    toolErrors,
    toolErrorRate: toolCalls > 0 ? toolErrors / toolCalls : 0,
    corrections,
    correctionRate: userTurns > 0 ? (corrections / userTurns) * 10 : 0,
    toolLoad: userTurns > 0 ? toolCalls / userTurns : 0,
    evidenceTurns: evidence.evidenceTurns,
    answerBeforeEvidence: evidence.answerBeforeEvidence,
    answerBeforeEvidenceRate: evidence.evidenceTurns > 0 ? evidence.answerBeforeEvidence / evidence.evidenceTurns : 0,
    evidenceUnreadableTurns: evidence.evidenceUnreadableTurns,
    wallMs: firstTime !== null && lastTime !== null ? lastTime - firstTime : 0,
    firstTime,
    lastTime,
  }
}

/**
 * Evidence-order accounting. A turn is the event run between one user
 * message and the next; it is evidence-eligible when it holds at least one
 * assistant message and one non-error tool result. The answer message is the
 * eligible turn's assistant message with the longest visible text (ties
 * break to the later message, since a final answer tends to come last); the
 * turn counts against the session when that answer precedes the turn's
 * first non-error tool result. Turns whose assistant content is entirely
 * unreadable are excluded and counted separately, and events before the
 * first user message open no turn.
 */
function countAnswerBeforeEvidence(events: readonly EvalEvent[]): {
  readonly evidenceTurns: number
  readonly answerBeforeEvidence: number
  readonly evidenceUnreadableTurns: number
} {
  const turns: EvalEvent[][] = []
  let current: EvalEvent[] = []
  let opened = false
  for (const event of events) {
    if (event.kind === 'user') {
      if (opened) turns.push(current)
      current = []
      opened = true
    } else if (opened) {
      current.push(event)
    }
  }
  if (opened) turns.push(current)

  let evidenceTurns = 0
  let answerBeforeEvidence = 0
  let evidenceUnreadableTurns = 0
  for (const turn of turns) {
    const answers = turn.filter((e) => e.kind === 'assistant')
    if (answers.length === 0) continue
    const evidence = turn.filter((e) => e.kind === 'tool_result' && e.isError !== true)
    if (evidence.length === 0) continue
    const readable = answers.filter((e) => typeof e.textLength === 'number')
    if (readable.length === 0) {
      evidenceUnreadableTurns += 1
      continue
    }
    let answer = readable[0]!
    for (const candidate of readable) if (candidate.textLength! >= answer.textLength!) answer = candidate
    evidenceTurns += 1
    if (answer.seq < evidence[0]!.seq) answerBeforeEvidence += 1
  }
  return { evidenceTurns, answerBeforeEvidence, evidenceUnreadableTurns }
}

/**
 * Project raw session-log events into the evaluation vocabulary.
 *
 * Defensive by design: the adapter matches the `user/message`,
 * `assistant/message`, `tool/call`, `tool/result` event-type vocabulary
 * (plus role-based fallbacks) and never throws — unknown shapes are skipped.
 * The message envelope is read from either location it occurs: canonical
 * session events carry the payload under `data.message` (with tool names at
 * `data.name`), while pre-envelope and test shapes put it at the top-level
 * `message` / `payload` key.
 */
export function adaptEvents(raw: readonly unknown[]): EvalEvent[] {
  const out: EvalEvent[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const event = raw[i] as Record<string, unknown> | null
    if (event == null || typeof event !== 'object') continue
    const seq = typeof event.seq === 'number' ? event.seq : i
    const time = typeof event.time === 'number' ? event.time : 0
    const data = isRecord(event.data) ? event.data : undefined
    const message = firstRecord(event.message, event.payload, data?.message)
    const typeRaw = String(event.type ?? message?.type ?? '')
    const kind = classify(typeRaw, message)
    if (kind === null) continue
    const isError = readBool(message, 'isError') ?? readBool(message, 'is_error') ?? readBool(event, 'isError')
    const tool = firstString(message?.tool, data?.name)
    const textLength = kind === 'assistant' ? assistantTextLength(message?.content) : undefined
    out.push({
      seq,
      time,
      kind,
      tool: kind === 'tool_call' || kind === 'tool_result' ? tool : undefined,
      isError: kind === 'tool_result' ? isError === true : undefined,
      textLength: kind === 'assistant' ? textLength : undefined,
    })
  }
  return out.sort((a, b) => a.seq - b.seq)
}

/**
 * Guardrail note: when the raw log has events but none of them project into
 * the evaluation vocabulary, the metrics are zeros because the format
 * drifted — not because the session was empty. Returns the note text for
 * the grade card, or null when the projection is trustworthy.
 */
export function zeroProjectionNote(raw: readonly unknown[]): string | null {
  return raw.length > 0 && adaptEvents(raw).length === 0
    ? 'Projected 0 events from a non-empty log; session format may have drifted from what this version understands.'
    : null
}

function classify(type: string, message: Record<string, unknown> | undefined): EvalEventKind | null {
  const t = type.toLowerCase()
  if (t.includes('user/message') || t === 'user') return 'user'
  if (t.includes('assistant/message') || t === 'assistant') return 'assistant'
  if (t.includes('tool/call') || t.includes('tool_call')) return 'tool_call'
  if (t.includes('tool/result') || t.includes('tool_result')) return 'tool_result'
  const role = message?.role
  if (role === 'user') return 'user'
  if (role === 'assistant') return 'assistant'
  return null
}

function readBool(source: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = source?.[key]
  return typeof value === 'boolean' ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstRecord(...values: readonly unknown[]): Record<string, unknown> | undefined {
  for (const value of values) if (isRecord(value)) return value
  return undefined
}

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) if (typeof value === 'string') return value
  return undefined
}

/**
 * Measure the visible answer text of one assistant message: the length of
 * string content, or the summed length of `text`-block strings for block
 * content (reasoning and tool-call blocks contribute 0). `undefined` when
 * the content shape is unrecognized — those turns are excluded from
 * Evidence order rather than guessed at.
 */
function assistantTextLength(content: unknown): number | undefined {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return undefined
  let total = 0
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') total += block.text.length
  }
  return total
}
