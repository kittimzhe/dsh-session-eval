import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildArchiveFromLog, buildZip } from 'dsh-session-export'
import { executeEval, parseEvalArgs, EVAL_USAGE } from '../src/evalCommand.ts'
import { bandsFingerprint, loadBaselineRecords, resolveBaselinePath, BASELINE_DIR, BASELINE_FILE } from '../src/baseline.ts'
import { DEFAULT_GRADE_BANDS } from '../src/grade.ts'
import { VERSION } from '../src/version.ts'
import type { SessionHeader } from '@deepseek-ai/dsh-session'

const turn = (base: number, error = false) => [
  { type: 'user/message', seq: base, time: base * 100, message: { role: 'user' } },
  { type: 'assistant/message', seq: base + 1, time: (base + 1) * 100, message: { role: 'assistant' } },
  { type: 'tool/call', seq: base + 2, time: (base + 2) * 100, message: { tool: 'bash' } },
  { type: 'tool/result', seq: base + 3, time: (base + 3) * 100, message: { tool: 'bash', isError: error } },
]

function makeSeam(logs: Record<string, unknown[]>, version?: number) {
  return {
    async readSession(id: { toString(): string }) {
      const key = String(id)
      if (!(key in logs)) throw new Error('session not found')
      return { events: logs[key]!, ...(version !== undefined ? { session: { version } } : {}) }
    },
  }
}

const invocation = (rawInput: string, cwd?: string) => ({
  rawInput,
  agent: { session: { id: 'current-session', ...(cwd !== undefined ? { header: { cwd } } : {}) } },
}) as never

async function tempCwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'eval-out-'))
}

const LOGS: Record<string, unknown[]> = { 'current-session': [...turn(1), ...turn(5, true)] }

describe('parseEvalArgs — --out and --attach', () => {
  it('parses the new flags and their combinations', () => {
    expect(parseEvalArgs('--out card.json')).toEqual({ out: 'card.json' })
    expect(parseEvalArgs('--attach')).toEqual({ attach: true })
    expect(parseEvalArgs('--id abc --out r.jsonl --attach')).toEqual({ sessionId: 'abc', out: 'r.jsonl', attach: true })
    expect(parseEvalArgs('--json --out report.md')).toEqual({ json: true, out: 'report.md' })
  })

  it('rejects missing, repeated, and unknown-extension --out paths', () => {
    expect(parseEvalArgs('--out')).toBe(`--out requires a path value.\n${EVAL_USAGE}`)
    expect(parseEvalArgs('--out --json')).toBe(`--out requires a path value.\n${EVAL_USAGE}`)
    expect(parseEvalArgs('--out a.json --out b.json')).toBe(`--out may be given only once.\n${EVAL_USAGE}`)
    expect(parseEvalArgs('--out report.txt')).toBe(`--out requires a path ending in .json, .md, or .jsonl.\n${EVAL_USAGE}`)
    expect(parseEvalArgs('--out report')).toBe(`--out requires a path ending in .json, .md, or .jsonl.\n${EVAL_USAGE}`)
  })

  it('rejects repeated --attach and its combination with --report', () => {
    expect(parseEvalArgs('--attach --attach')).toBe(`--attach may be given only once.\n${EVAL_USAGE}`)
    expect(parseEvalArgs('--attach --report b.zip')).toBe(`--attach and --report are mutually exclusive.\n${EVAL_USAGE}`)
    expect(parseEvalArgs('--report b.zip --attach')).toBe(`--attach and --report are mutually exclusive.\n${EVAL_USAGE}`)
    // --out stays combinable with --report, and --id with everything but --report.
    expect(parseEvalArgs('--report b.zip --out g.json')).toEqual({ report: 'b.zip', out: 'g.json' })
  })
})

describe('/eval --out (json)', () => {
  it('writes the exact --json object, terminal output unchanged', async () => {
    const cwd = await tempCwd()
    try {
      const seam = makeSeam(LOGS, 3)
      const filed = await executeEval({} as never, invocation('--out card.json', cwd), seam as never)
      const plain = await executeEval({} as never, invocation('', cwd), seam as never)
      const jsonRun = await executeEval({} as never, invocation('--json', cwd), seam as never)
      expect(filed.kind).toBe('success')
      // The terminal keeps its normal output (the text card without --json)…
      expect((filed as { text: string }).text).toBe((plain as { text: string }).text)
      // …and the file carries the exact --json payload plus a trailing newline.
      const fileText = await readFile(join(cwd, 'card.json'), 'utf8')
      expect(fileText).toBe(`${(jsonRun as { text: string }).text}\n`)
      const parsed = JSON.parse(fileText)
      expect(Object.keys(parsed).sort()).toEqual(['card', 'generator', 'metrics', 'sessionFormatVersion'])
      expect(parsed.generator).toBe(`dsh-session-eval v${VERSION}`)
      expect(parsed.sessionFormatVersion).toBe(3)
      expect(parsed.metrics.toolCalls).toBe(2)
      expect(parsed.card.overall).toBeTruthy()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('/eval --out (md)', () => {
  it('writes the terminal card as a fenced Markdown block', async () => {
    const cwd = await tempCwd()
    try {
      const seam = makeSeam(LOGS, 3)
      const filed = await executeEval({} as never, invocation('--out card.md', cwd), seam as never)
      const plain = await executeEval({} as never, invocation('', cwd), seam as never)
      expect(filed.kind).toBe('success')
      expect((filed as { text: string }).text).toBe((plain as { text: string }).text)
      expect(await readFile(join(cwd, 'card.md'), 'utf8')).toBe(`\`\`\`text\n${(plain as { text: string }).text}\n\`\`\`\n`)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('/eval --out (jsonl)', () => {
  it('writes one BaselineRecord-schema line with source "out"', async () => {
    const cwd = await tempCwd()
    try {
      const seam = makeSeam(LOGS, 3)
      const result = await executeEval({} as never, invocation('--out card.jsonl', cwd), seam as never)
      expect(result.kind).toBe('success')
      const raw = await readFile(join(cwd, 'card.jsonl'), 'utf8')
      expect(raw.endsWith('\n')).toBe(true)
      const lines = raw.split('\n').filter((line) => line.trim() !== '')
      expect(lines).toHaveLength(1)
      const record = JSON.parse(lines[0]!) as Record<string, unknown>
      expect(Object.keys(record).sort()).toEqual(
        ['at', 'bandsFingerprint', 'card', 'generator', 'metrics', 'sessionId', 'sessionFormatVersion', 'source'].sort(),
      )
      expect(record.source).toBe('out')
      expect(record.sessionId).toBe('current-session')
      expect(record.generator).toBe(`dsh-session-eval v${VERSION}`)
      expect(record.sessionFormatVersion).toBe(3)
      expect(record.bandsFingerprint).toBe(bandsFingerprint(DEFAULT_GRADE_BANDS))
      expect(Number.isFinite(Date.parse(record.at as string))).toBe(true)
      expect((record.metrics as { toolCalls: number }).toolCalls).toBe(2)
      expect((record.metrics as { toolErrors: number }).toolErrors).toBe(1)
      expect((record.card as { overall: string }).overall).toBeTruthy()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('round-trips through the baseline store reader (same schema, interoperable)', async () => {
    const cwd = await tempCwd()
    try {
      const seam = makeSeam(LOGS, 3)
      await executeEval({} as never, invocation('--out card.jsonl', cwd), seam as never)
      const line = await readFile(join(cwd, 'card.jsonl'), 'utf8')
      // Drop the exported line into a store-shaped file and read it back.
      await mkdir(join(cwd, BASELINE_DIR), { recursive: true })
      await writeFile(resolveBaselinePath(cwd), line, 'utf8')
      const load = await loadBaselineRecords(resolveBaselinePath(cwd))
      expect(load.badLines).toBe(0)
      expect(load.records).toHaveLength(1)
      expect(load.records[0]!.source).toBe('out')
      expect(load.records[0]!.sessionId).toBe('current-session')
      expect(load.records[0]!.bandsFingerprint).toBe(bandsFingerprint(DEFAULT_GRADE_BANDS))
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('honors --id: the record describes the graded session', async () => {
    const cwd = await tempCwd()
    try {
      const seam = makeSeam({ ...LOGS, 'other-session': [...turn(1)] })
      await executeEval({} as never, invocation('--id other-session --out card.jsonl', cwd), seam as never)
      const record = JSON.parse(await readFile(join(cwd, 'card.jsonl'), 'utf8')) as Record<string, unknown>
      expect(record.sessionId).toBe('other-session')
      // No header version on the seam read → explicit null, never a guessed zero.
      expect(record.sessionFormatVersion).toBeNull()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('/eval --out with --report', () => {
  const header: SessionHeader = {
    version: 3,
    id: 'session-aaaabbbb-0000-0000-0000-000000000000' as never,
    createdAt: 1_700_000_000_000,
    isSeeded: false,
  }

  it('grades an artifact into the same three formats', async () => {
    const cwd = await tempCwd()
    try {
      const archive = buildArchiveFromLog({ session: header, events: [...turn(10)] as never })
      const bundle = Buffer.from(
        buildZip([
          { name: 'transcript.json', data: new TextEncoder().encode('{"format":"dsh-transcript"}') },
          { name: 'archive.zip', data: archive.zip },
          { name: 'manifest.json', data: new TextEncoder().encode('{}') },
        ]),
      )
      const readFileSeam = (path: string): Buffer => {
        if (path !== '/x/bundle.zip') {
          const err = new Error(`ENOENT: no such file ${path}`) as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        }
        return bundle
      }
      const seam = makeSeam({})

      const jsonl = await executeEval({} as never, invocation(`--report /x/bundle.zip --out ${join(cwd, 'g.jsonl')}`, cwd), seam as never, {}, readFileSeam)
      expect(jsonl.kind).toBe('success')
      const record = JSON.parse(await readFile(join(cwd, 'g.jsonl'), 'utf8')) as Record<string, unknown>
      expect(record.sessionId).toBe(header.id)
      expect(record.sessionFormatVersion).toBeNull()
      expect(record.source).toBe('out')

      const md = await executeEval({} as never, invocation(`--report /x/bundle.zip --out ${join(cwd, 'g.md')}`, cwd), seam as never, {}, readFileSeam)
      expect(md.kind).toBe('success')
      const mdText = await readFile(join(cwd, 'g.md'), 'utf8')
      expect(mdText).toContain('```text')
      expect(mdText).toContain('from artifact /x/bundle.zip (archive.zip)')

      const json = await executeEval({} as never, invocation(`--report /x/bundle.zip --out ${join(cwd, 'g.json')}`, cwd), seam as never, {}, readFileSeam)
      expect(json.kind).toBe('success')
      const parsed = JSON.parse(await readFile(join(cwd, 'g.json'), 'utf8')) as Record<string, unknown>
      expect(parsed.source).toBe('from artifact /x/bundle.zip (archive.zip)')
      expect(parsed.sessionFormatVersion).toBeNull()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('/eval --out file behavior', () => {
  it('overwrites an existing output file', async () => {
    const cwd = await tempCwd()
    try {
      await writeFile(join(cwd, 'card.json'), 'stale content that must disappear', 'utf8')
      const seam = makeSeam(LOGS, 3)
      const result = await executeEval({} as never, invocation('--out card.json', cwd), seam as never)
      expect(result.kind).toBe('success')
      const text = await readFile(join(cwd, 'card.json'), 'utf8')
      expect(text).not.toBe('stale content that must disappear')
      expect(JSON.parse(text).generator).toBe(`dsh-session-eval v${VERSION}`)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('reports unwritable paths without creating parent directories', async () => {
    const cwd = await tempCwd()
    try {
      const seam = makeSeam(LOGS, 3)
      const result = await executeEval({} as never, invocation('--out missing/card.json', cwd), seam as never)
      expect(result.kind).toBe('error')
      expect((result as { text: string }).text).toContain('Could not write eval report to')
      await expect(access(join(cwd, 'missing'))).rejects.toThrow()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})
