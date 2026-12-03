import { describe, expect, it } from 'vitest'
import { artifactId8, gradeCompanionPath, latestExportArtifact, writeGradeCompanion, type AttachIo } from '../src/attach.ts'

describe('artifactId8', () => {
  it('mirrors the export writer: strip session- prefix, keep 8 chars', () => {
    expect(artifactId8('session-ca62e005-1234-5678')).toBe('ca62e005')
    expect(artifactId8('ca62e005-1234')).toBe('ca62e005')
    expect(artifactId8('short')).toBe('short')
    expect(artifactId8('session-abc')).toBe('abc')
  })
})

describe('latestExportArtifact', () => {
  it('matches transcript artifacts in all three extensions and bundles', () => {
    const id = 'session-ca62e005-x'
    expect(latestExportArtifact(['transcript-ca62e005-20261104-120000.md'], id)).toBe('transcript-ca62e005-20261104-120000.md')
    expect(latestExportArtifact(['transcript-ca62e005-20261104-120000.json'], id)).toBe('transcript-ca62e005-20261104-120000.json')
    expect(latestExportArtifact(['transcript-ca62e005-20261104-120000.html'], id)).toBe('transcript-ca62e005-20261104-120000.html')
    expect(latestExportArtifact(['bundle-ca62e005-20261104-120000.zip'], id)).toBe('bundle-ca62e005-20261104-120000.zip')
  })

  it('picks the newest by the YYYYMMDD-HHMMSS slug across kinds', () => {
    const names = [
      'bundle-ca62e005-20261104-120000.zip',
      'transcript-ca62e005-20261231-235959.md',
      'transcript-ca62e005-20261105-120000.md',
      'transcript-ca62e005-20261104-115959.json',
    ]
    expect(latestExportArtifact(names, 'session-ca62e005-x')).toBe('transcript-ca62e005-20261231-235959.md')
    expect(latestExportArtifact(['bundle-ca62e005-20261231-235959.zip', 'transcript-ca62e005-20261230-235959.md'], 'session-ca62e005-x')).toBe('bundle-ca62e005-20261231-235959.zip')
  })

  it('breaks same-second ties deterministically by name', () => {
    const names = ['transcript-x1-20261104-120000.json', 'transcript-x1-20261104-120000.md']
    expect(latestExportArtifact(names, 'x1')).toBe('transcript-x1-20261104-120000.md')
    // 'md' sorts above 'json', and the pick is stable under reordering.
    expect(latestExportArtifact([...names].reverse(), 'x1')).toBe('transcript-x1-20261104-120000.md')
  })

  it('ignores other sessions, non-artifacts, sidecars and archives', () => {
    const names = [
      'transcript-ca62e009-20261231-235959.md', // another session's artifact
      'transcript-ca62e00-20261231-235959.md', // a shorter id that shares the prefix
      'archive-ca62e005-20261231-235959.zip', // archives are not transcripts/bundles
      'diff-1760000000000.html',
      'transcript-ca62e005-20261231-235959.md.manifest.json', // manifest sidecar
      'transcript-ca62e005-20261231-235959.zip', // transcript prefix, bundle extension
      'bundle-ca62e005-20261231-235959.md', // bundle prefix, transcript extension
      'transcript-ca62e005-2026123-235959.md', // malformed slug (7-digit day part)
      'transcript-ca62e005-20261231-235959.txt', // foreign extension
      'notes.md',
    ]
    expect(latestExportArtifact(names, 'session-ca62e005-x')).toBeNull()
  })

  it('returns null for an empty directory or a session with no token overlap', () => {
    expect(latestExportArtifact([], 'session-ca62e005-x')).toBeNull()
    expect(latestExportArtifact(['transcript-ffffffff-20261231-235959.md'], 'session-ca62e005-x')).toBeNull()
  })
})

describe('gradeCompanionPath', () => {
  it('appends .grade.json to the full artifact basename', () => {
    expect(gradeCompanionPath('/w/dsh-transcripts/transcript-ab-20261104-120000.md')).toBe('/w/dsh-transcripts/transcript-ab-20261104-120000.md.grade.json')
    expect(gradeCompanionPath('/w/dsh-transcripts/bundle-ab-20261104-120000.zip')).toBe('/w/dsh-transcripts/bundle-ab-20261104-120000.zip.grade.json')
  })
})

/** In-memory AttachIo that records every call and keeps file contents. */
function recordingIo(failRename = false): AttachIo & { readonly calls: string[]; readonly files: Map<string, string> } {
  const calls: string[] = []
  const files = new Map<string, string>()
  return {
    calls,
    files,
    async readdir() {
      calls.push('readdir')
      return [...files.keys()]
    },
    async writeFile(path, data) {
      calls.push(`write:${path}`)
      files.set(path, data)
    },
    async rename(from, to) {
      calls.push(`rename:${from}->${to}`)
      if (failRename) throw new Error('disk full')
      const content = files.get(from)
      if (content !== undefined) {
        files.set(to, content)
        files.delete(from)
      }
    },
    async unlink(path) {
      calls.push(`unlink:${path}`)
      files.delete(path)
    },
  }
}

describe('writeGradeCompanion', () => {
  const artifact = '/w/dsh-transcripts/transcript-ab-20261104-120000.md'

  it('writes temp-then-rename and lands pretty JSON with a trailing newline', async () => {
    const io = recordingIo()
    const path = await writeGradeCompanion(artifact, { hello: 'world' }, io)
    expect(path).toBe(`${artifact}.grade.json`)
    expect(io.calls).toHaveLength(2)
    const temp = io.calls[0]!.slice('write:'.length)
    // The temp file is hidden (dot-prefixed) so it can never match the
    // artifact patterns, and carries pid+counter for concurrent runs.
    expect(temp).toMatch(/^\/w\/dsh-transcripts\/\.transcript-ab-20261104-120000\.md\.grade\.tmp-\d+-\d+$/)
    expect(io.calls[1]).toBe(`rename:${temp}->${artifact}.grade.json`)
    expect(io.files.get(`${artifact}.grade.json`)).toBe(`${JSON.stringify({ hello: 'world' }, null, 2)}\n`)
    expect(io.files.has(temp)).toBe(false)
  })

  it('cleans up the temp file and rethrows when the rename fails', async () => {
    const io = recordingIo(true)
    await expect(writeGradeCompanion(artifact, { a: 1 }, io)).rejects.toThrow('disk full')
    expect(io.calls).toHaveLength(3)
    const temp = io.calls[0]!.slice('write:'.length)
    expect(io.calls[2]).toBe(`unlink:${temp}`)
    // The target was never created and the temp file is gone.
    expect(io.files.has(`${artifact}.grade.json`)).toBe(false)
    expect(io.files.has(temp)).toBe(false)
  })

  it('overwrites an existing companion via the rename', async () => {
    const io = recordingIo()
    await writeGradeCompanion(artifact, { version: 1 }, io)
    const first = io.calls[0]!
    await writeGradeCompanion(artifact, { version: 2 }, io)
    // Second pass used its own temp name and moved onto the same target.
    expect(io.calls[2]).toMatch(/^write:/)
    expect(io.calls[3]).toMatch(new RegExp(`->${artifact.replace(/\./g, '\\.')}\\.grade\\.json$`))
    expect(first).not.toBe(io.calls[2])
    expect(io.files.get(`${artifact}.grade.json`)).toContain('"version": 2')
  })
})
