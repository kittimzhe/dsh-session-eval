/**
 * Grade-companion location and writing for `/eval --attach`.
 *
 * dsh-session-export lands its artifacts in
 * `<session cwd>/dsh-transcripts/` under timestamped names:
 * `transcript-<id8>-YYYYMMDD-HHMMSS.(md|json|html)` and
 * `bundle-<id8>-YYYYMMDD-HHMMSS.zip`. `--attach` finds the newest one
 * belonging to the graded session and writes a companion grade card
 * beside it — the evidence report and its measurement lying side by
 * side on disk, with no copy/paste of session ids.
 *
 * The filename contract is a few string predicates, reimplemented here
 * instead of imported from dsh-session-export: zero cross-package
 * runtime dependencies, and the naming rules stay pinned in one place.
 *
 * All filesystem effects sit behind one injectable seam ({@link AttachIo}),
 * so every function here is testable without the command layer.
 *
 * @module dsh-session-eval/attach
 */
import { readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** Directory dsh-session-export writes its artifacts into, inside the session cwd. */
export const TRANSCRIPTS_DIR = 'dsh-transcripts'

/** Filesystem seam for attach (injectable for tests). */
export interface AttachIo {
  /** List the entry names of one directory (ENOENT is handled by the caller). */
  readonly readdir: (dir: string) => Promise<readonly string[]>
  /** Write a fresh file — the temporary half of the atomic write. */
  readonly writeFile: (path: string, data: string) => Promise<unknown>
  /** Atomically move the temporary file onto its final name. */
  readonly rename: (from: string, to: string) => Promise<unknown>
  /** Best-effort cleanup of the temporary file when the rename fails. */
  readonly unlink: (path: string) => Promise<unknown>
}

/** The default seam over `node:fs/promises`. */
export const nodeAttachIo: AttachIo = {
  readdir: (dir) => readdir(dir),
  writeFile: (path, data) => writeFile(path, data, 'utf8'),
  rename: (from, to) => rename(from, to),
  unlink: (path) => unlink(path),
}

/**
 * The id token dsh-session-export stamps into artifact filenames: the
 * session id minus any `session-` prefix, first 8 characters. A local
 * twin of the exporter's helper — deliberately not imported, so this
 * plugin takes on no cross-package dependency for one string slice.
 */
export function artifactId8(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8)
}

/** Length of the `YYYYMMDD-HHMMSS` timestamp slug artifact names carry. */
const SLUG_LENGTH = 15

/** Extensions a transcript artifact can carry after the slug. */
const TRANSCRIPT_EXTENSIONS: readonly string[] = ['.md', '.json', '.html']

/**
 * Match `name` against `<kind>-<token>-<slug><extension>`; returns the
 * slug when it fits exactly, null otherwise. The exact-extension check
 * keeps sidecars (`.manifest.json`) and foreign files from matching.
 */
function matchArtifactName(name: string, prefix: string, extensions: readonly string[]): string | null {
  if (!name.startsWith(prefix)) return null
  const rest = name.slice(prefix.length)
  const slug = rest.slice(0, SLUG_LENGTH)
  if (!/^\d{8}-\d{6}$/.test(slug)) return null
  if (!extensions.includes(rest.slice(SLUG_LENGTH))) return null
  return slug
}

/**
 * The newest dsh-session-export artifact filename for one session among
 * `names` (transcripts in `.md`/`.json`/`.html`, bundles in `.zip`), or
 * null when the session was never exported. Fixed-width digit slugs make
 * lexicographic order chronological order — no date parsing needed — and
 * same-second ties (same slug, different extension) break by name so the
 * pick stays deterministic.
 */
export function latestExportArtifact(names: readonly string[], sessionId: string): string | null {
  const token = artifactId8(sessionId)
  let best: { readonly name: string; readonly slug: string } | null = null
  for (const name of names) {
    const slug =
      matchArtifactName(name, `transcript-${token}-`, TRANSCRIPT_EXTENSIONS) ??
      matchArtifactName(name, `bundle-${token}-`, ['.zip'])
    if (slug === null) continue
    if (best === null || slug > best.slug || (slug === best.slug && name > best.name)) best = { name, slug }
  }
  return best === null ? null : best.name
}

/** The companion grade-card path for one artifact: `<artifact>.grade.json`. */
export function gradeCompanionPath(artifactPath: string): string {
  return `${artifactPath}.grade.json`
}

/** Monotonic counter so concurrent companion writes never share a temp name. */
let tempCounter = 0

/**
 * Write the grade companion next to an artifact, atomically: serialize
 * to a hidden temp file in the same directory, then rename it onto the
 * final name — a reader sees either the old file or the complete new
 * one, never a half-written card. If the rename fails, the temp file is
 * unlinked best-effort and the original error propagates. Returns the
 * companion path.
 */
export async function writeGradeCompanion(artifactPath: string, payload: unknown, io: AttachIo = nodeAttachIo): Promise<string> {
  const target = gradeCompanionPath(artifactPath)
  const temp = join(dirname(artifactPath), `.${basename(artifactPath)}.grade.tmp-${process.pid}-${++tempCounter}`)
  await io.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`)
  try {
    await io.rename(temp, target)
  } catch (error) {
    try {
      await io.unlink(temp)
    } catch {
      // Best-effort cleanup; the original error is the one to report.
    }
    throw error
  }
  return target
}

/**
 * The newest dsh-session-export artifact path for one session under
 * `dir` (normally `<session cwd>/dsh-transcripts`), or null when the
 * session was never exported. A missing directory counts as
 * never-exported; other read errors propagate to the caller.
 */
export async function findLatestExportArtifact(dir: string, sessionId: string, io: AttachIo = nodeAttachIo): Promise<string | null> {
  let names: readonly string[]
  try {
    names = await io.readdir(dir)
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'ENOENT') return null
    throw error
  }
  const name = latestExportArtifact(names, sessionId)
  return name === null ? null : join(dir, name)
}
