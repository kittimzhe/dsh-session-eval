import { SessionId } from "@deepseek-ai/dsh-session";
import { Context } from "@deepseek-ai/cordis";
import { CommandInvocation, CommandResult } from "@deepseek-ai/dsh-commands";
//#region src/types.d.ts
/**
 * Core types for retrospective session evaluation.
 *
 * The plugin projects raw session events into a small event vocabulary once
 * (see {@link adaptEvents}), then every metric, grade, and trend computation
 * is pure over plain data — no LLM judges, no network, no nondeterminism.
 *
 * @module dsh-session-eval/types
 */
/** Event kinds the evaluation layer reasons about. */
type EvalEventKind = 'user' | 'assistant' | 'tool_call' | 'tool_result';
/** One projected session event. */
interface EvalEvent {
  /** Raw-log sequence number of the source event. */
  readonly seq: number;
  /** Event time in epoch milliseconds. */
  readonly time: number;
  /** Projected kind. */
  readonly kind: EvalEventKind;
  /** Tool name for `tool_call` / `tool_result` events. */
  readonly tool?: string;
  /** Whether a `tool_result` reported an error. */
  readonly isError?: boolean;
  /**
   * Visible answer-text length for `assistant` events: the string length for
   * string content, or the summed length of `text` blocks for block content.
   * `undefined` when the content shape is unrecognized. The length, not the
   * text, is kept — grading never needs the words themselves.
   */
  readonly textLength?: number;
}
/** Deterministic per-session metrics. */
interface SessionMetrics {
  readonly sessionId: string;
  readonly events: number;
  readonly userTurns: number;
  readonly assistantMessages: number;
  readonly toolCalls: number;
  readonly toolErrors: number;
  /** toolErrors / max(1, toolCalls). 0 when no tool calls. */
  readonly toolErrorRate: number;
  /** Extra user messages inside consecutive-user runs (re-ask signals). */
  readonly corrections: number;
  /** corrections per 10 user turns. */
  readonly correctionRate: number;
  /** toolCalls / max(1, userTurns). */
  readonly toolLoad: number;
  /**
   * Turns that pair at least one assistant message with at least one
   * non-error tool result — the denominator of Evidence order.
   */
  readonly evidenceTurns: number;
  /** Evidence-eligible turns whose answer message preceded the turn's first non-error tool result. */
  readonly answerBeforeEvidence: number;
  /** answerBeforeEvidence / max(1, evidenceTurns). 0 when no evidence-eligible turns. */
  readonly answerBeforeEvidenceRate: number;
  /** Turns excluded from Evidence order because no assistant content was readable. */
  readonly evidenceUnreadableTurns: number;
  /** wall-clock span in ms (last.time - first.time); 0 for empty sessions. */
  readonly wallMs: number;
  readonly firstTime: number | null;
  readonly lastTime: number | null;
}
/** Letter grade for one dimension. */
type Grade = 'A' | 'B' | 'C' | 'D' | 'E';
/** One graded dimension. */
interface DimensionGrade {
  readonly dimension: 'Reliability' | 'Re-ask' | 'Tool load' | 'Evidence order';
  readonly grade: Grade | 'n/a';
  readonly detail: string;
}
/** Deterministic grade card for one session. */
interface GradeCard {
  readonly sessionId: string;
  readonly dimensions: readonly DimensionGrade[];
  /** Worst non-n/a dimension grade; 'n/a' when all dimensions are n/a. */
  readonly overall: Grade | 'n/a';
  readonly notes: readonly string[];
}
/** Verdict for one dimension between two sessions. */
interface DimensionDelta {
  readonly dimension: DimensionGrade['dimension'];
  readonly before: string;
  readonly after: string;
  readonly verdict: 'improved' | 'regressed' | 'flat';
  /**
   * Signed numeric difference (after − before) in the dimension's own unit:
   * an error-rate fraction for Reliability, corrections per 10 turns for
   * Re-ask, calls per turn for Tool load. Consumers format it for display;
   * see {@link ./trend.ts | formatDimensionChange}.
   */
  readonly change: number;
}
/** Cross-session regression report. */
interface TrendReport {
  readonly before: SessionMetrics;
  readonly after: SessionMetrics;
  readonly deltas: readonly DimensionDelta[];
  readonly overall: 'improved' | 'regressed' | 'flat';
  readonly summary: string;
}
//#endregion
//#region src/metrics.d.ts
/** Compute the deterministic metric set for one session. */
declare function computeMetrics(sessionId: string, events: readonly EvalEvent[]): SessionMetrics;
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
declare function adaptEvents(raw: readonly unknown[]): EvalEvent[];
/**
 * Guardrail note: when the raw log has events but none of them project into
 * the evaluation vocabulary, the metrics are zeros because the format
 * drifted — not because the session was empty. Returns the note text for
 * the grade card, or null when the projection is trustworthy.
 */
declare function zeroProjectionNote(raw: readonly unknown[]): string | null;
//#endregion
//#region src/grade.d.ts
/**
 * Grade bands per dimension, overridable from the plugin config (#1).
 * Each array holds the A/B/C/D upper bounds in ascending order; anything
 * above the D bound grades E. Reliability bounds are error-rate fractions,
 * re-ask bounds are corrections per 10 user turns, tool-load bounds are
 * calls per turn as [lowC, lowB, highC, highD], and evidence-order bounds
 * are answered-before-evidence rate fractions (lower is better).
 */
interface GradeBands {
  readonly reliability: readonly [number, number, number, number];
  readonly reask: readonly [number, number, number, number];
  readonly toolLoad: readonly [number, number, number, number];
  readonly evidenceOrder: readonly [number, number, number, number];
}
/**
 * Grade one session deterministically. `bands` may override any subset of
 * the dimensions; unspecified ones keep the documented defaults.
 */
declare function gradeSession(m: SessionMetrics, bands?: Partial<GradeBands>): GradeCard;
//#endregion
//#region src/trend.d.ts
/**
 * Format one dimension's numeric change (from {@link DimensionDelta.change})
 * as a signed human-readable string — percentage points for the two rate
 * dimensions (Reliability, Evidence order), raw metric units for the rest.
 * Zero rounds to `±0.0` instead of a fake sign.
 */
declare function formatDimensionChange(dimension: DimensionDelta['dimension'], change: number): string;
/** Compare two sessions dimension by dimension. */
declare function compareSessions(before: SessionMetrics, after: SessionMetrics): TrendReport;
//#endregion
//#region src/baseline.d.ts
/** Directory name inside the session cwd that holds the baseline store. */
declare const BASELINE_DIR = ".dsh-evals";
/** File name of the baseline store inside {@link BASELINE_DIR}. */
declare const BASELINE_FILE = "baseline.jsonl";
/** Filesystem seam for the baseline store (injectable for tests). */
interface BaselineIo {
  /** Create the store directory (idempotent). */
  readonly mkdir: (dir: string) => Promise<unknown>;
  /** Append one already-serialized line to the store. */
  readonly append: (path: string, data: string) => Promise<unknown>;
  /** Read the whole store as UTF-8 text. */
  readonly read: (path: string) => Promise<string>;
  /** Delete the store file. */
  readonly unlink: (path: string) => Promise<unknown>;
}
/** The default seam over `node:fs/promises`. */
declare const nodeBaselineIo: BaselineIo;
/** Which command wrote a record: `set` (/eval-baseline) or `out` (/eval --out … .jsonl). */
type BaselineSource = 'set' | 'out';
/**
 * One persisted baseline record: the full grade card of the moment, plus the
 * version stamps a later `/eval-baseline compare` checks before trusting it.
 * This is also the interop schema `/eval --out <path>.jsonl` writes — one
 * line per grading pass, readable by the same loader.
 */
interface BaselineRecord {
  /** ISO timestamp of when the record was written. */
  readonly at: string;
  /** The session that was graded. */
  readonly sessionId: string;
  /** Generator stamp, `dsh-session-eval v<VERSION>` at write time. */
  readonly generator: string;
  /** Session header format version when readable, else null. */
  readonly sessionFormatVersion: number | null;
  /** Full deterministic metrics of the graded session. */
  readonly metrics: SessionMetrics;
  /** Grade card (Overall + every dimension) of the graded session. */
  readonly card: GradeCard;
  /** Fingerprint of the grade bands that produced this record's grades. */
  readonly bandsFingerprint: string;
  /** Which command wrote the record. */
  readonly source: BaselineSource;
}
/** What `loadBaselineRecords` found in the store. */
interface BaselineLoad {
  /** Whether the store file exists at all. */
  readonly exists: boolean;
  /** Parsed records in append order (oldest first). */
  readonly records: readonly BaselineRecord[];
  /** How many non-empty lines failed to parse into a record. */
  readonly badLines: number;
}
/** Resolve the baseline store path for a workspace cwd. */
declare function resolveBaselinePath(cwd: string): string;
/**
 * Fingerprint of the grade bands that decide this record's grades:
 * sha256 over the plugin version and the effective bands, truncated to 16
 * hex chars — enough to detect any accidental threshold change without
 * printing the whole config.
 */
declare function bandsFingerprint(bands: GradeBands): string;
/** Merge partial bands over the defaults — the bands a grade actually ran with. */
declare function effectiveBands(bands: Partial<GradeBands>): GradeBands;
/** The record `set` persists for one grading pass; `at` defaults to now. */
declare function buildBaselineRecord(input: {
  readonly sessionId: string;
  readonly sessionFormatVersion: number | null;
  readonly metrics: SessionMetrics;
  readonly card: GradeCard;
  /** The effective (fully merged) grade bands used for this card. */
  readonly bands: GradeBands;
  readonly at?: string;
  /** Which command wrote the record; defaults to `set`. */
  readonly source?: BaselineSource;
}): BaselineRecord;
/** Append one record as a single JSON line (creates the directory first). */
declare function appendBaselineRecord(path: string, record: BaselineRecord, io?: BaselineIo): Promise<void>;
/**
 * Load and parse the store: one record per non-empty line; bad lines are
 * skipped and counted, never fatal. A missing file loads as
 * `{ exists: false, … }` so `clear` can be friendly about it.
 * Throws only for non-ENOENT read errors; callers report them.
 */
declare function loadBaselineRecords(path: string, io?: BaselineIo): Promise<BaselineLoad>;
/**
 * The latest baseline record: the last line. Append order is the store's
 * physical truth, so this stays deterministic even under clock skew; the
 * list renderer reads the same order backwards for "newest first".
 */
declare function latestBaseline(records: readonly BaselineRecord[]): BaselineRecord | null;
//#endregion
//#region src/attach.d.ts
/** Directory dsh-session-export writes its artifacts into, inside the session cwd. */
declare const TRANSCRIPTS_DIR = "dsh-transcripts";
/** Filesystem seam for attach (injectable for tests). */
interface AttachIo {
  /** List the entry names of one directory (ENOENT is handled by the caller). */
  readonly readdir: (dir: string) => Promise<readonly string[]>;
  /** Write a fresh file — the temporary half of the atomic write. */
  readonly writeFile: (path: string, data: string) => Promise<unknown>;
  /** Atomically move the temporary file onto its final name. */
  readonly rename: (from: string, to: string) => Promise<unknown>;
  /** Best-effort cleanup of the temporary file when the rename fails. */
  readonly unlink: (path: string) => Promise<unknown>;
}
/** The default seam over `node:fs/promises`. */
declare const nodeAttachIo: AttachIo;
/**
 * The id token dsh-session-export stamps into artifact filenames: the
 * session id minus any `session-` prefix, first 8 characters. A local
 * twin of the exporter's helper — deliberately not imported, so this
 * plugin takes on no cross-package dependency for one string slice.
 */
declare function artifactId8(sessionId: string): string;
/**
 * The newest dsh-session-export artifact filename for one session among
 * `names` (transcripts in `.md`/`.json`/`.html`, bundles in `.zip`), or
 * null when the session was never exported. Fixed-width digit slugs make
 * lexicographic order chronological order — no date parsing needed — and
 * same-second ties (same slug, different extension) break by name so the
 * pick stays deterministic.
 */
declare function latestExportArtifact(names: readonly string[], sessionId: string): string | null;
/** The companion grade-card path for one artifact: `<artifact>.grade.json`. */
declare function gradeCompanionPath(artifactPath: string): string;
/**
 * Write the grade companion next to an artifact, atomically: serialize
 * to a hidden temp file in the same directory, then rename it onto the
 * final name — a reader sees either the old file or the complete new
 * one, never a half-written card. If the rename fails, the temp file is
 * unlinked best-effort and the original error propagates. Returns the
 * companion path.
 */
declare function writeGradeCompanion(artifactPath: string, payload: unknown, io?: AttachIo): Promise<string>;
/**
 * The newest dsh-session-export artifact path for one session under
 * `dir` (normally `<session cwd>/dsh-transcripts`), or null when the
 * session was never exported. A missing directory counts as
 * never-exported; other read errors propagate to the caller.
 */
declare function findLatestExportArtifact(dir: string, sessionId: string, io?: AttachIo): Promise<string | null>;
//#endregion
//#region src/artifact.d.ts
/** Filesystem seam (injectable for tests). */
type ReadFile = (path: string) => Buffer;
//#endregion
//#region src/evalCommand.d.ts
declare const EVAL_USAGE = "Usage: /eval [--id <sessionId>] [--report <bundle-or-archive.zip>] [--json] [--out <path.(json|md|jsonl)>] [--attach]";
declare const EVAL_DIFF_USAGE = "Usage: /eval-diff <beforeSessionId> <afterSessionId> [--json]";
declare function id8(sessionId: string): string;
/** Args for /eval. */
interface EvalArgs {
  readonly sessionId?: string;
  readonly report?: string;
  readonly json?: boolean;
  /** Write the grade to a file; the extension (.json/.md/.jsonl) picks the format. */
  readonly out?: string;
  /** Write a companion grade card next to the session's newest dsh-transcripts artifact. */
  readonly attach?: boolean;
}
/** Args for /eval-diff. */
interface EvalDiffArgs {
  readonly beforeId: string;
  readonly afterId: string;
  readonly json?: boolean;
}
/** Parse /eval input; returns args or a usage-error string. */
declare function parseEvalArgs(rawInput: string): EvalArgs | string;
/** Parse /eval-diff input; returns args or a usage-error string. */
declare function parseEvalDiffArgs(rawInput: string): EvalDiffArgs | string;
/** Render a grade card as terminal text. */
declare function renderCard(card: GradeCard, generator: string): string;
/** Render a trend report as terminal text. */
declare function renderTrend(report: TrendReport, generator: string): string;
/**
 * One read through the session-query seam. The header rides along so the
 * format-version guardrail can stamp outputs; `session` is optional because
 * test seams and older backends may not carry it.
 */
interface SessionLog {
  readonly events: readonly unknown[];
  readonly session?: {
    readonly version?: unknown;
    readonly cwd?: unknown;
  };
}
interface QuerySeam {
  readSession(id: ReturnType<typeof SessionId>): Promise<SessionLog>;
}
/**
 * Session-log format version from the read snapshot's header
 * (`SessionHeader.version`), or null when the seam did not carry a header —
 * e.g. artifact grading, where the archived JSONL has no header line.
 */
declare function readFormatVersion(log: {
  session?: {
    version?: unknown;
  };
}): number | null;
/** Execute /eval against the session-query seam or an exported artifact. */
declare function executeEval(ctx: Context, invocation: CommandInvocation, seam?: QuerySeam, bands?: Partial<GradeBands>, readFile?: ReadFile, attachIo?: AttachIo): Promise<CommandResult>;
/** Execute /eval-diff against the session-query seam. */
declare function executeEvalDiff(ctx: Context, invocation: CommandInvocation, seam?: QuerySeam): Promise<CommandResult>;
//#endregion
//#region src/historyCommand.d.ts
declare const EVAL_HISTORY_USAGE = "Usage: /eval-history [N] [--json] [--out PATH] [--since 24h|7d|30d]  (N = last N sessions, 1-20, default 5; --since grades only sessions whose latest activity falls inside the window)";
/** Args for /eval-history. */
interface EvalHistoryArgs {
  readonly count: number;
  readonly json: boolean;
  readonly out?: string;
  /** Time window from --since; grades only sessions whose latest activity falls inside. */
  readonly since?: {
    label: string;
    ms: number;
  };
}
/** Parse /eval-history input; returns args or a usage-error string. */
declare function parseEvalHistoryArgs(rawInput: string): EvalHistoryArgs | string;
/** One graded session in a history report. */
interface HistoryEntry {
  readonly sessionId: string;
  readonly createdAt: number | null;
  readonly metrics: SessionMetrics;
  readonly card: GradeCard;
}
/** The full /eval-history report. */
interface HistoryReport {
  readonly entries: readonly HistoryEntry[];
  readonly trend: TrendReport | null;
  /** The --since label this report was filtered by, if any. */
  readonly sinceLabel?: string;
}
/** The slice of sessionQuery this command consumes (structural, for testability). */
interface HistorySeam {
  listSessions(): Promise<ReadonlyArray<{
    header: {
      id: unknown;
      createdAt: unknown;
      cwd?: unknown;
    };
  }>>;
  readSession(id: ReturnType<typeof SessionId>): Promise<{
    events: readonly unknown[];
  }>;
}
/**
 * Render a history report as a CSV matrix: one row per session, header row
 * first, so spreadsheets and `pandas.read_csv` consume it directly. The
 * letter columns (`overall` … `evidenceOrder`) carry grades ('A'–'E',
 * 'n/a'); the numeric columns carry the raw metric values — the two rates
 * as 0–1 fractions, `correctionRate` per 10 user turns, `toolLoadValue`
 * calls per turn (named `…Value` because the bare `toolLoad` name is
 * already the grade-letter column). `at` is the session creation time as
 * ISO-8601 UTC, empty when the header carried none.
 */
declare function renderHistoryCsv(report: HistoryReport): string;
/** Render a history report as terminal text. */
declare function renderHistory(report: HistoryReport): string;
/** Execute /eval-history against the session-query seam. */
declare function executeEvalHistory(ctx: Context, invocation: CommandInvocation, seam?: HistorySeam, bands?: Partial<GradeBands>): Promise<CommandResult>;
//#endregion
//#region src/baselineCommand.d.ts
declare const EVAL_BASELINE_USAGE = "Usage: /eval-baseline set [--id <sessionId>] | compare [--id <sessionId>] | list [N] | clear";
/** The slice of sessionQuery this command consumes (structural, for testability). */
interface BaselineSeam {
  readSession(id: ReturnType<typeof SessionId>): Promise<{
    events: readonly unknown[];
    session?: {
      version?: unknown;
    };
  }>;
}
/** Args for the four /eval-baseline subcommands. */
type EvalBaselineArgs = {
  readonly action: 'set';
  readonly sessionId?: string;
} | {
  readonly action: 'compare';
  readonly sessionId?: string;
} | {
  readonly action: 'list';
  readonly count: number;
} | {
  readonly action: 'clear';
};
/** Parse /eval-baseline input; returns args or a usage-error string. */
declare function parseEvalBaselineArgs(rawInput: string): EvalBaselineArgs | string;
/**
 * Execute /eval-baseline against the session-query seam and the workspace
 * baseline store. The store directory is the session's cwd (falling back to
 * the process cwd), the same workspace a `/eval-history --out` file lands in.
 */
declare function executeEvalBaseline(ctx: Context, invocation: CommandInvocation, seam?: BaselineSeam, bands?: Partial<GradeBands>, io?: BaselineIo): Promise<CommandResult>;
//#endregion
//#region src/version.d.ts
/**
 * Single source of truth for the plugin version string.
 *
 * @module dsh-session-eval/version
 */
declare const VERSION = "0.7.0";
//#endregion
//#region src/index.d.ts
declare const name = "session-eval";
declare const inject: string[];
/**
 * Plugin entry: mount the /eval, /eval-diff, /eval-history and /eval-baseline
 * commands.
 *
 * `config` is the plugin's node in the host config tree (per-profile): its
 * `gradeBands` block overrides the default grade thresholds — see config.ts.
 * Invalid config fails fast here, at plugin load, rather than mid-grade.
 * The effective bands also feed the baseline fingerprint, so a config change
 * makes `/eval-baseline compare` warn about crossing band sets.
 */
declare function apply(ctx: Context, config?: unknown): void;
//#endregion
export { type AttachIo, BASELINE_DIR, BASELINE_FILE, type BaselineIo, type BaselineLoad, type BaselineRecord, type BaselineSeam, type BaselineSource, type DimensionDelta, type DimensionGrade, EVAL_BASELINE_USAGE, EVAL_DIFF_USAGE, EVAL_HISTORY_USAGE, EVAL_USAGE, type EvalArgs, type EvalBaselineArgs, type EvalDiffArgs, type EvalEvent, type EvalEventKind, type EvalHistoryArgs, type Grade, type GradeCard, type HistoryEntry, type HistoryReport, type HistorySeam, type SessionMetrics, TRANSCRIPTS_DIR, type TrendReport, VERSION, adaptEvents, appendBaselineRecord, apply, artifactId8, bandsFingerprint, buildBaselineRecord, compareSessions, computeMetrics, effectiveBands, executeEval, executeEvalBaseline, executeEvalDiff, executeEvalHistory, findLatestExportArtifact, formatDimensionChange, gradeCompanionPath, gradeSession, id8, inject, latestBaseline, latestExportArtifact, loadBaselineRecords, name, nodeAttachIo, nodeBaselineIo, parseEvalArgs, parseEvalBaselineArgs, parseEvalDiffArgs, parseEvalHistoryArgs, readFormatVersion, renderCard, renderHistory, renderHistoryCsv, renderTrend, resolveBaselinePath, writeGradeCompanion, zeroProjectionNote };