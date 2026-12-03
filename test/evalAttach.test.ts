import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { executeEval } from '../src/evalCommand.ts'
import { bandsFingerprint } from '../src/baseline.ts'
import { DEFAULT_GRADE_BANDS } from '../src/grade.ts'
import { TRANSCRIPTS_DIR, type AttachIo } from '../src/attach.ts'
import { VERSION } from '../src/version.ts'

const turn = (base: number, error = false) => [
  { type: 'user/message', seq: base, time: base * 100, message: { role: 'user' } },
  { type: 'assistant/message', seq: base + 1, time: (base + 1) * 100, message: { role: 'assistant' } },
  { type: 'tool/call', seq: base + 2, time: (base + 2) * 100, message: { tool: 'bash' } },
  { type: 'tool/result', seq: base + 3, time: (base + 3) * 100, message: { tool: 'bash', isError: error } },
]

function makeSeam(logs: Record<string, unknown[]>, session?: { version?: number; cwd?: string }) {
  return {
    async readSession(id: { toString(): string }) {
      const key = String(id)
      if (!(key in logs)) throw new Error('session not found')
      return { events: logs[key]!, ...(session !== undefined ? { session } : {}) }
    },
  }
}

const invocation = (rawInput: string, cwd?: string) => ({
  rawInput,
  agent: { session: { id: 'current-session', ...(cwd !== undefined ? { header: { cwd } } : {}) } },
}) as never

async function tempCwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'eval-attach-'))
}

/** Seed a dsh-transcripts directory with fake export artifacts. */
async function seedArtifacts(cwd: string, names: readonly string[]): Promise<void> {
  await mkdir(join(cwd, TRANSCRIPTS_DIR), { recursive: true })
  for (const name of names) await writeFile(join(cwd, TRANSCRIPTS_DIR, name), `fake ${name}\n`, 'utf8')
}

const LOGS: Record<string, unknown[]> = { 'current-session': [...turn(1), ...turn(5, true)] }

describe('/eval --attach', () => {
  it('writes a companion grade card next to the newest transcript artifact', async () => {
    const cwd = await tempCwd()
    try {
      await seedArtifacts(cwd, ['transcript-current--20261104-120000.md', 'unrelated.txt'])
      const result = await executeEval({} as never, invocation('--attach', cwd), makeSeam(LOGS, { version: 3 }) as never)
      expect(result.kind).toBe('success')
      const text = (result as { text: string }).text
      expect(text).toContain('Session eval — current-…')
      expect(text).toContain(`Grade companion written → ${join(cwd, TRANSCRIPTS_DIR, 'transcript-current--20261104-120000.md.grade.json')}`)

      const companion = JSON.parse(await readFile(join(cwd, TRANSCRIPTS_DIR, 'transcript-current--20261104-120000.md.grade.json'), 'utf8')) as Record<string, unknown>
      expect(Object.keys(companion)).toEqual([
        'generator',
        'sessionFormatVersion',
        'sessionId',
        'metrics',
        'card',
        'bandsFingerprint',
        'at',
      ])
      expect(companion.generator).toBe(`dsh-session-eval v${VERSION}`)
      expect(companion.sessionFormatVersion).toBe(3)
      expect(companion.sessionId).toBe('current-session')
      expect((companion.metrics as { toolCalls: number }).toolCalls).toBe(2)
      expect((companion.card as { overall: string }).overall).toBeTruthy()
      expect(companion.bandsFingerprint).toBe(bandsFingerprint(DEFAULT_GRADE_BANDS))
      expect(Number.isFinite(Date.parse(companion.at as string))).toBe(true)

      // Atomic write leaves exactly the artifact plus its companion — no temp files.
      expect((await readdir(join(cwd, TRANSCRIPTS_DIR))).sort()).toEqual(['transcript-current--20261104-120000.md', 'transcript-current--20261104-120000.md.grade.json', 'unrelated.txt'].sort())
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('picks the newest artifact when several exist, across kinds', async () => {
    const cwd = await tempCwd()
    try {
      await seedArtifacts(cwd, [
        'transcript-current--20261104-120000.md',
        'bundle-current--20261231-235959.zip',
        'transcript-current--20261230-235959.json',
      ])
      const result = await executeEval({} as never, invocation('--attach', cwd), makeSeam(LOGS) as never)
      expect(result.kind).toBe('success')
      expect((result as { text: string }).text).toContain(`bundle-current--20261231-235959.zip.grade.json`)
      expect((result as { text: string }).text).not.toContain('20261104-120000.md.grade.json')
      const names = await readdir(join(cwd, TRANSCRIPTS_DIR))
      expect(names).toContain('bundle-current--20261231-235959.zip.grade.json')
      expect(names).not.toContain('transcript-current--20261104-120000.md.grade.json')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('stays friendly when the session was never exported', async () => {
    const cwd = await tempCwd()
    try {
      const result = await executeEval({} as never, invocation('--attach', cwd), makeSeam(LOGS, { version: 3 }) as never)
      expect(result.kind).toBe('success')
      const text = (result as { text: string }).text
      // The grade still happened, the hint is actionable, and nothing was written.
      expect(text).toContain('Overall:')
      expect(text).toContain('no dsh-session-export artifact found for session current-; run /transcript first — the grade card was printed above')
      expect(await readdir(cwd)).toEqual([])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('/eval --attach --id', () => {
  it('locates artifacts under the graded session’s own cwd, not the invoking one', async () => {
    const cwd = await tempCwd() // where /eval runs (invocation cwd)
    const other = await tempCwd() // where the graded session lives and exports
    try {
      await seedArtifacts(other, ['transcript-ca62e005-20261104-120000.md'])
      const seam = makeSeam({ 'session-ca62e005-1234': [...turn(1)] }, { version: 4, cwd: other })
      const result = await executeEval({} as never, invocation('--id session-ca62e005-1234 --attach', cwd), seam as never)
      expect(result.kind).toBe('success')
      const companionPath = join(other, TRANSCRIPTS_DIR, 'transcript-ca62e005-20261104-120000.md.grade.json')
      expect((result as { text: string }).text).toContain(`Grade companion written → ${companionPath}`)
      const companion = JSON.parse(await readFile(companionPath, 'utf8')) as Record<string, unknown>
      expect(companion.sessionId).toBe('session-ca62e005-1234')
      expect(companion.sessionFormatVersion).toBe(4)
      // Nothing landed in the invoking workspace.
      expect(await readdir(cwd)).toEqual([])
    } finally {
      await rm(cwd, { recursive: true, force: true })
      await rm(other, { recursive: true, force: true })
    }
  })
})

describe('/eval --attach --json', () => {
  it('keeps the output parseable and reports the companion path as a field', async () => {
    const cwd = await tempCwd()
    try {
      await seedArtifacts(cwd, ['transcript-current--20261104-120000.md'])
      const result = await executeEval({} as never, invocation('--attach --json', cwd), makeSeam(LOGS, { version: 3 }) as never)
      expect(result.kind).toBe('success')
      const parsed = JSON.parse((result as { text: string }).text)
      expect(parsed.sessionFormatVersion).toBe(3)
      expect(parsed.attach).toBe(join(cwd, TRANSCRIPTS_DIR, 'transcript-current--20261104-120000.md.grade.json'))
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('reports null when no artifact exists, without breaking the JSON', async () => {
    const cwd = await tempCwd()
    try {
      const result = await executeEval({} as never, invocation('--attach --json', cwd), makeSeam(LOGS) as never)
      expect(result.kind).toBe('success')
      const parsed = JSON.parse((result as { text: string }).text)
      expect(parsed.attach).toBeNull()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('/eval --attach failure handling', () => {
  it('surfaces companion write failures and cleans up the temp file', async () => {
    const cwd = await tempCwd()
    try {
      await seedArtifacts(cwd, ['transcript-current--20261104-120000.md'])
      const calls: string[] = []
      const failingIo: AttachIo = {
        async readdir(dir) {
          return readdir(dir)
        },
        async writeFile(path, data) {
          calls.push(`write:${path}`)
          await writeFile(path, data)
        },
        async rename() {
          calls.push('rename')
          throw new Error('EIO: rename failed')
        },
        async unlink(path) {
          calls.push(`unlink:${path}`)
          await unlink(path)
        },
      }
      const result = await executeEval({} as never, invocation('--attach', cwd), makeSeam(LOGS) as never, {}, undefined, failingIo)
      expect(result.kind).toBe('error')
      expect((result as { text: string }).text).toContain('Could not write grade companion to')
      expect((result as { text: string }).text).toContain('EIO: rename failed')
      // The temp file was attempted and cleaned; the target never appeared.
      expect(calls[2]).toMatch(/^unlink:/)
      const names = await readdir(join(cwd, TRANSCRIPTS_DIR))
      expect(names).toEqual(['transcript-current--20261104-120000.md'])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})
