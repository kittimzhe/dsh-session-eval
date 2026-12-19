import { SessionId } from "@deepseek-ai/dsh-session";
import { crc32, inflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
//#region src/metrics.ts
/** Count a correction signal for every extra user message inside a consecutive-user run. */
function countCorrections(events) {
	let corrections = 0;
	let runLength = 0;
	for (const event of events) if (event.kind === "user") {
		runLength += 1;
		if (runLength >= 2) corrections += 1;
	} else runLength = 0;
	return corrections;
}
/** Compute the deterministic metric set for one session. */
function computeMetrics(sessionId, events) {
	const userTurns = events.filter((e) => e.kind === "user").length;
	const assistantMessages = events.filter((e) => e.kind === "assistant").length;
	const toolEvents = events.filter((e) => e.kind === "tool_call");
	const toolResults = events.filter((e) => e.kind === "tool_result");
	const toolCalls = Math.max(toolEvents.length, toolResults.length);
	const toolErrors = toolResults.filter((e) => e.isError === true).length;
	const corrections = countCorrections(events);
	const evidence = countAnswerBeforeEvidence(events);
	const times = events.map((e) => e.time).filter((t) => Number.isFinite(t));
	const firstTime = times.length > 0 ? Math.min(...times) : null;
	const lastTime = times.length > 0 ? Math.max(...times) : null;
	return {
		sessionId,
		events: events.length,
		userTurns,
		assistantMessages,
		toolCalls,
		toolErrors,
		toolErrorRate: toolCalls > 0 ? toolErrors / toolCalls : 0,
		corrections,
		correctionRate: userTurns > 0 ? corrections / userTurns * 10 : 0,
		toolLoad: userTurns > 0 ? toolCalls / userTurns : 0,
		evidenceTurns: evidence.evidenceTurns,
		answerBeforeEvidence: evidence.answerBeforeEvidence,
		answerBeforeEvidenceRate: evidence.evidenceTurns > 0 ? evidence.answerBeforeEvidence / evidence.evidenceTurns : 0,
		evidenceUnreadableTurns: evidence.evidenceUnreadableTurns,
		wallMs: firstTime !== null && lastTime !== null ? lastTime - firstTime : 0,
		firstTime,
		lastTime
	};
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
function countAnswerBeforeEvidence(events) {
	const turns = [];
	let current = [];
	let opened = false;
	for (const event of events) if (event.kind === "user") {
		if (opened) turns.push(current);
		current = [];
		opened = true;
	} else if (opened) current.push(event);
	if (opened) turns.push(current);
	let evidenceTurns = 0;
	let answerBeforeEvidence = 0;
	let evidenceUnreadableTurns = 0;
	for (const turn of turns) {
		const answers = turn.filter((e) => e.kind === "assistant");
		if (answers.length === 0) continue;
		const evidence = turn.filter((e) => e.kind === "tool_result" && e.isError !== true);
		if (evidence.length === 0) continue;
		const readable = answers.filter((e) => typeof e.textLength === "number");
		if (readable.length === 0) {
			evidenceUnreadableTurns += 1;
			continue;
		}
		let answer = readable[0];
		for (const candidate of readable) if (candidate.textLength >= answer.textLength) answer = candidate;
		evidenceTurns += 1;
		if (answer.seq < evidence[0].seq) answerBeforeEvidence += 1;
	}
	return {
		evidenceTurns,
		answerBeforeEvidence,
		evidenceUnreadableTurns
	};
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
function adaptEvents(raw) {
	const out = [];
	for (let i = 0; i < raw.length; i += 1) {
		const event = raw[i];
		if (event == null || typeof event !== "object") continue;
		const seq = typeof event.seq === "number" ? event.seq : i;
		const time = typeof event.time === "number" ? event.time : 0;
		const data = isRecord(event.data) ? event.data : void 0;
		const message = firstRecord(event.message, event.payload, data?.message);
		const kind = classify(String(event.type ?? message?.type ?? ""), message);
		if (kind === null) continue;
		const isError = readBool(message, "isError") ?? readBool(message, "is_error") ?? readBool(event, "isError");
		const tool = firstString(message?.tool, data?.name);
		const textLength = kind === "assistant" ? assistantTextLength(message?.content) : void 0;
		out.push({
			seq,
			time,
			kind,
			tool: kind === "tool_call" || kind === "tool_result" ? tool : void 0,
			isError: kind === "tool_result" ? isError === true : void 0,
			textLength: kind === "assistant" ? textLength : void 0
		});
	}
	return out.sort((a, b) => a.seq - b.seq);
}
/**
* Guardrail note: when the raw log has events but none of them project into
* the evaluation vocabulary, the metrics are zeros because the format
* drifted — not because the session was empty. Returns the note text for
* the grade card, or null when the projection is trustworthy.
*/
function zeroProjectionNote(raw) {
	return raw.length > 0 && adaptEvents(raw).length === 0 ? "Projected 0 events from a non-empty log; session format may have drifted from what this version understands." : null;
}
function classify(type, message) {
	const t = type.toLowerCase();
	if (t.includes("user/message") || t === "user") return "user";
	if (t.includes("assistant/message") || t === "assistant") return "assistant";
	if (t.includes("tool/call") || t.includes("tool_call")) return "tool_call";
	if (t.includes("tool/result") || t.includes("tool_result")) return "tool_result";
	const role = message?.role;
	if (role === "user") return "user";
	if (role === "assistant") return "assistant";
	return null;
}
function readBool(source, key) {
	const value = source?.[key];
	return typeof value === "boolean" ? value : void 0;
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function firstRecord(...values) {
	for (const value of values) if (isRecord(value)) return value;
}
function firstString(...values) {
	for (const value of values) if (typeof value === "string") return value;
}
/**
* Measure the visible answer text of one assistant message: the length of
* string content, or the summed length of `text`-block strings for block
* content (reasoning and tool-call blocks contribute 0). `undefined` when
* the content shape is unrecognized — those turns are excluded from
* Evidence order rather than guessed at.
*/
function assistantTextLength(content) {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return void 0;
	let total = 0;
	for (const block of content) if (isRecord(block) && block.type === "text" && typeof block.text === "string") total += block.text.length;
	return total;
}
//#endregion
//#region src/zip.ts
/**
* Minimal single-file ZIP reader (methods 0 and 8, no external dependency).
*
* The mirror of dsh-session-export's `util/zip.ts` writer: parses the
* End-of-Central-Directory record, walks the central directory, and inflates
* each entry with raw DEFLATE (`node:zlib.inflateRawSync`, ZIP method 8) or
* copies stored entries (method 0). Data descriptors are not needed because
* the writer emits none; CRC32 is verified per entry. Only the features the
* toolchain's own archives use are supported — a ZIP using extensions beyond
* that is rejected with a clear error, not misread.
*
* @module dsh-session-eval/zip
*/
const EOCD_SIG = 101010256;
const CD_SIG = 33639248;
const LFH_SIG = 67324752;
/** Locate the EOCD record: normally the last 22 bytes; scan back over a comment if present. */
function findEocd(buf) {
	const limit = Math.max(0, buf.length - 22 - 65536);
	for (let i = buf.length - 22; i >= limit; i -= 1) if (buf.readUInt32LE(i) === EOCD_SIG) return i;
	return -1;
}
/**
* Read every entry of a ZIP archive. Throws `Error` with a plain message on
* anything that is not a supported archive (truncated, unknown method, or a
* CRC mismatch) — callers surface the message to the user.
*/
function readZipEntries(buf) {
	const eocd = findEocd(buf);
	if (eocd < 0) throw new Error("not a ZIP archive (no end-of-central-directory record)");
	const entryCount = buf.readUInt16LE(eocd + 10);
	const cdOffset = buf.readUInt32LE(eocd + 16);
	const entries = [];
	let p = cdOffset;
	for (let i = 0; i < entryCount; i += 1) {
		if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) throw new Error(`corrupt ZIP: central directory entry ${i} is unreadable`);
		const method = buf.readUInt16LE(p + 10);
		const crcExpected = buf.readUInt32LE(p + 16);
		const compressedSize = buf.readUInt32LE(p + 20);
		const rawSize = buf.readUInt32LE(p + 24);
		const nameLength = buf.readUInt16LE(p + 28);
		const extraLength = buf.readUInt16LE(p + 30);
		const commentLength = buf.readUInt16LE(p + 32);
		const localOffset = buf.readUInt32LE(p + 42);
		const name = buf.toString("utf8", p + 46, p + 46 + nameLength);
		if (buf.readUInt32LE(localOffset) !== LFH_SIG) throw new Error(`corrupt ZIP: entry "${name}" has no local file header`);
		const lfhNameLength = buf.readUInt16LE(localOffset + 26);
		const lfhExtraLength = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + lfhNameLength + lfhExtraLength;
		const compressed = buf.subarray(dataStart, dataStart + compressedSize);
		let raw;
		if (method === 0) raw = Buffer.from(compressed);
		else if (method === 8) raw = inflateRawSync(compressed);
		else throw new Error(`unsupported ZIP compression method ${method} for entry "${name}"`);
		if (raw.length !== rawSize) throw new Error(`corrupt ZIP: entry "${name}" decompressed to the wrong size`);
		if (crc32(raw) >>> 0 !== crcExpected) throw new Error(`corrupt ZIP: CRC mismatch for entry "${name}"`);
		entries.push({
			name,
			data: raw
		});
		p += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}
//#endregion
//#region src/artifact.ts
/**
* Evidence-handoff loader: grade a session straight from an artifact
* dsh-session-export already wrote (#8 closure).
*
* A bundle ZIP (`bundle-<id8>-<timestamp>.zip`) carries the raw JSONL
* archive as a nested `archive.zip`, and a `/archive` ZIP carries
* `session.jsonl` at its root. Both are the canonical event log — the same
* bytes `readSession` would return — so grading from an artifact matches
* grading through the seam exactly, and works after the session is gone
* from the store.
*
* @module dsh-session-eval/artifact
*/
function jsonlEvents(data) {
	const out = [];
	for (const line of data.toString("utf8").split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		out.push(JSON.parse(trimmed));
	}
	return out;
}
function byName(entries) {
	return new Map(entries.map((entry) => [entry.name, entry.data]));
}
/** Parse one zip level; returns null when this level holds no session.jsonl. */
function loadFromZipLevel(buf, origin) {
	const files = byName(readZipEntries(buf));
	const jsonl = files.get("session.jsonl");
	if (jsonl === void 0) return null;
	const manifestRaw = files.get("manifest.json");
	const manifest = manifestRaw === void 0 ? {} : JSON.parse(manifestRaw.toString("utf8"));
	return {
		sessionId: typeof manifest.sessionId === "string" ? manifest.sessionId : "unknown-session",
		events: jsonlEvents(jsonl),
		origin
	};
}
/**
* Load a gradeable session from an exported artifact path — a bundle ZIP
* (nested archive) or a raw `/archive` ZIP. Returns a plain error string on
* anything unreadable or unrecognized; never throws.
*/
function loadReportArtifact(path, readFile) {
	let buf;
	try {
		buf = readFile(path);
	} catch (error) {
		return `Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	try {
		const nested = readZipEntries(buf).find((entry) => entry.name === "archive.zip");
		if (nested !== void 0) {
			const loaded = loadFromZipLevel(nested.data, `${path} (archive.zip)`);
			if (loaded !== null) return loaded;
		}
		const direct = loadFromZipLevel(buf, path);
		if (direct !== null) return direct;
		return `${path} is a ZIP but carries no session.jsonl (neither at the root nor inside archive.zip) — is it a transcript report rather than a bundle or archive?`;
	} catch (error) {
		return `Could not load artifact ${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
}
//#endregion
//#region src/grade.ts
/** The documented defaults; unchanged when no config is given. */
const DEFAULT_GRADE_BANDS = {
	reliability: [
		.05,
		.1,
		.2,
		.35
	],
	reask: [
		0,
		1,
		2,
		4
	],
	toolLoad: [
		.1,
		.5,
		8,
		20
	],
	evidenceOrder: [
		.1,
		.3,
		.5,
		.7
	]
};
function gradeBy(rate, bands) {
	const grades = [
		"A",
		"B",
		"C",
		"D"
	];
	for (let i = 0; i < bands.length; i++) if (rate <= bands[i]) return grades[i];
	return "E";
}
const ORDER = [
	"A",
	"B",
	"C",
	"D",
	"E"
];
function worst(a, b) {
	return ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b;
}
function pct$1(rate) {
	return `${(rate * 100).toFixed(1)}%`;
}
/**
* Grade one session deterministically. `bands` may override any subset of
* the dimensions; unspecified ones keep the documented defaults.
*/
function gradeSession(m, bands = {}) {
	const b = {
		...DEFAULT_GRADE_BANDS,
		...bands
	};
	const dimensions = [];
	const notes = [];
	if (m.toolCalls === 0) {
		dimensions.push({
			dimension: "Reliability",
			grade: "n/a",
			detail: "no tool calls"
		});
		notes.push("Reliability is n/a — the session made no tool calls.");
	} else {
		const grade = gradeBy(m.toolErrorRate, b.reliability);
		dimensions.push({
			dimension: "Reliability",
			grade,
			detail: `${m.toolErrors}/${m.toolCalls} tool results errored (${pct$1(m.toolErrorRate)})`
		});
	}
	if (m.userTurns === 0) dimensions.push({
		dimension: "Re-ask",
		grade: "n/a",
		detail: "no user turns"
	});
	else {
		const grade = gradeBy(m.correctionRate, b.reask);
		dimensions.push({
			dimension: "Re-ask",
			grade,
			detail: `${m.corrections} re-ask signal(s) over ${m.userTurns} turns (${m.correctionRate.toFixed(1)}/10 turns)`
		});
	}
	if (m.userTurns === 0 || m.toolCalls === 0) dimensions.push({
		dimension: "Tool load",
		grade: "n/a",
		detail: "no tool activity"
	});
	else {
		const [lowC, lowB, highC, highD] = b.toolLoad;
		let grade = "A";
		if (m.toolLoad < lowB) grade = m.toolLoad < lowC ? "C" : "B";
		if (m.toolLoad > highC) grade = worst(grade, m.toolLoad > highD ? "D" : "C");
		dimensions.push({
			dimension: "Tool load",
			grade,
			detail: `${m.toolLoad.toFixed(1)} tool calls per turn`
		});
	}
	if (m.evidenceTurns === 0) {
		dimensions.push({
			dimension: "Evidence order",
			grade: "n/a",
			detail: "no answer-with-evidence turns"
		});
		notes.push("Evidence order is n/a — no turn paired an assistant answer with non-error tool evidence.");
	} else {
		const grade = gradeBy(m.answerBeforeEvidenceRate, b.evidenceOrder);
		dimensions.push({
			dimension: "Evidence order",
			grade,
			detail: `${m.answerBeforeEvidence}/${m.evidenceTurns} turns answered before evidence (${pct$1(m.answerBeforeEvidenceRate)})`
		});
	}
	if (m.evidenceUnreadableTurns > 0) notes.push(`Evidence order excluded ${m.evidenceUnreadableTurns} turn(s) whose assistant content was unreadable.`);
	if (m.events === 0) notes.push("Session is empty — all dimensions are provisional.");
	if (m.wallMs > 0 && m.userTurns > 0) notes.push(`Wall time ${(m.wallMs / 6e4).toFixed(1)} min over ${m.userTurns} turns.`);
	const graded = dimensions.filter((d) => d.grade !== "n/a");
	const overall = graded.length === 0 ? "n/a" : graded.reduce((acc, d) => worst(acc, d.grade), "A");
	return {
		sessionId: m.sessionId,
		dimensions,
		overall,
		notes
	};
}
//#endregion
//#region src/trend.ts
/** Minimum absolute change treated as signal (not noise). */
const ERROR_RATE_EPSILON = .02;
const REASK_EPSILON = .5;
const TOOL_LOAD_EPSILON = 1;
/**
* Evidence-order rates move in coarse steps (one turn out of N), so the
* noise band is one turn in ten rather than Reliability's two points.
*/
const EVIDENCE_ORDER_EPSILON = .1;
/**
* Whether one side of a comparison carries Evidence-order metrics. Baseline
* records written by ≤0.5.0 predate the dimension and deserialize without
* the field; those comparisons skip it instead of grading `undefined`.
*/
function hasEvidenceOrder(metrics) {
	return "answerBeforeEvidenceRate" in metrics && typeof metrics.answerBeforeEvidenceRate === "number";
}
function pct(rate) {
	return `${(rate * 100).toFixed(1)}%`;
}
function verdict(before, after, eps, lowerIsBetter) {
	const delta = after - before;
	if (Math.abs(delta) <= eps) return "flat";
	return (lowerIsBetter ? delta < 0 : delta > 0) ? "improved" : "regressed";
}
/**
* Format one dimension's numeric change (from {@link DimensionDelta.change})
* as a signed human-readable string — percentage points for the two rate
* dimensions (Reliability, Evidence order), raw metric units for the rest.
* Zero rounds to `±0.0` instead of a fake sign.
*/
function formatDimensionChange(dimension, change) {
	const rate = dimension === "Reliability" || dimension === "Evidence order";
	const magnitude = rate ? Math.abs(change) * 100 : Math.abs(change);
	const unit = rate ? "pp" : "";
	return `${Number(magnitude.toFixed(1)) === 0 ? "±" : change > 0 ? "+" : "-"}${magnitude.toFixed(1)}${unit}`;
}
/** Compare two sessions dimension by dimension. */
function compareSessions(before, after) {
	const deltas = [];
	if (before.toolCalls > 0 || after.toolCalls > 0) deltas.push({
		dimension: "Reliability",
		before: `${(before.toolErrorRate * 100).toFixed(1)}%`,
		after: `${(after.toolErrorRate * 100).toFixed(1)}%`,
		verdict: verdict(before.toolErrorRate, after.toolErrorRate, ERROR_RATE_EPSILON, true),
		change: after.toolErrorRate - before.toolErrorRate
	});
	if (before.userTurns > 0 || after.userTurns > 0) deltas.push({
		dimension: "Re-ask",
		before: before.correctionRate.toFixed(1),
		after: after.correctionRate.toFixed(1),
		verdict: verdict(before.correctionRate, after.correctionRate, REASK_EPSILON, true),
		change: after.correctionRate - before.correctionRate
	});
	if (before.toolCalls > 0 || after.toolCalls > 0) deltas.push({
		dimension: "Tool load",
		before: before.toolLoad.toFixed(1),
		after: after.toolLoad.toFixed(1),
		verdict: verdict(before.toolLoad, after.toolLoad, TOOL_LOAD_EPSILON, false),
		change: after.toolLoad - before.toolLoad
	});
	if ((before.evidenceTurns > 0 || after.evidenceTurns > 0) && hasEvidenceOrder(before) && hasEvidenceOrder(after)) deltas.push({
		dimension: "Evidence order",
		before: pct(before.answerBeforeEvidenceRate),
		after: pct(after.answerBeforeEvidenceRate),
		verdict: verdict(before.answerBeforeEvidenceRate, after.answerBeforeEvidenceRate, EVIDENCE_ORDER_EPSILON, true),
		change: after.answerBeforeEvidenceRate - before.answerBeforeEvidenceRate
	});
	const improved = deltas.filter((d) => d.verdict === "improved").length;
	const regressed = deltas.filter((d) => d.verdict === "regressed").length;
	return {
		before,
		after,
		deltas,
		overall: regressed > improved ? "regressed" : improved > regressed ? "improved" : "flat",
		summary: deltas.length === 0 ? "No comparable dimensions — both sessions lack tool or turn activity." : `${improved} improved, ${regressed} regressed, ${deltas.length - improved - regressed} flat.`
	};
}
//#endregion
//#region src/version.ts
/**
* Single source of truth for the plugin version string.
*
* @module dsh-session-eval/version
*/
const VERSION = "0.7.1";
//#endregion
//#region src/baseline.ts
/**
* Baseline persistence: the per-workspace store `/eval-baseline` grades
* against.
*
* One JSON record per line, append-only, at
* `<session cwd>/.dsh-evals/baseline.jsonl` — the same
* "directory inside the session cwd" convention dsh-session-export uses for
* its report artifacts. Reading skips unparseable lines and counts them
* instead of rejecting the whole file (the same tolerance adaptEvents and
* the artifact loader apply); a record is only as trusted as the version
* stamps it carries, so every line records the generator version, the
* session format version, and a fingerprint of the grade bands that were
* active when it was written.
*
* All filesystem effects sit behind one injectable seam ({@link BaselineIo}),
* so every function here is testable without the command layer.
*
* @module dsh-session-eval/baseline
*/
/** Directory name inside the session cwd that holds the baseline store. */
const BASELINE_DIR = ".dsh-evals";
/** File name of the baseline store inside {@link BASELINE_DIR}. */
const BASELINE_FILE = "baseline.jsonl";
/** The default seam over `node:fs/promises`. */
const nodeBaselineIo = {
	mkdir: (dir) => mkdir(dir, { recursive: true }),
	append: (path, data) => appendFile(path, data, "utf8"),
	read: (path) => readFile(path, "utf8"),
	unlink: (path) => unlink(path)
};
/** Resolve the baseline store path for a workspace cwd. */
function resolveBaselinePath(cwd) {
	return join(cwd, BASELINE_DIR, BASELINE_FILE);
}
/**
* Fingerprint of the grade bands that decide this record's grades:
* sha256 over the plugin version and the effective bands, truncated to 16
* hex chars — enough to detect any accidental threshold change without
* printing the whole config.
*/
function bandsFingerprint(bands) {
	return createHash("sha256").update(JSON.stringify({
		v: VERSION,
		bands
	})).digest("hex").slice(0, 16);
}
/** Merge partial bands over the defaults — the bands a grade actually ran with. */
function effectiveBands(bands) {
	return {
		...DEFAULT_GRADE_BANDS,
		...bands
	};
}
/** The record `set` persists for one grading pass; `at` defaults to now. */
function buildBaselineRecord(input) {
	return {
		at: input.at ?? (/* @__PURE__ */ new Date()).toISOString(),
		sessionId: input.sessionId,
		generator: `dsh-session-eval v${VERSION}`,
		sessionFormatVersion: input.sessionFormatVersion,
		metrics: input.metrics,
		card: input.card,
		bandsFingerprint: bandsFingerprint(input.bands),
		source: input.source ?? "set"
	};
}
/** Append one record as a single JSON line (creates the directory first). */
async function appendBaselineRecord(path, record, io = nodeBaselineIo) {
	await io.mkdir(dirname(path));
	await io.append(path, `${JSON.stringify(record)}\n`);
}
function isRecordShape(value) {
	if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value;
	return typeof record.at === "string" && typeof record.sessionId === "string" && typeof record.generator === "string" && record.metrics != null && typeof record.metrics === "object" && !Array.isArray(record.metrics) && record.card != null && typeof record.card === "object" && !Array.isArray(record.card);
}
/**
* Load and parse the store: one record per non-empty line; bad lines are
* skipped and counted, never fatal. A missing file loads as
* `{ exists: false, … }` so `clear` can be friendly about it.
* Throws only for non-ENOENT read errors; callers report them.
*/
async function loadBaselineRecords(path, io = nodeBaselineIo) {
	let text;
	try {
		text = await io.read(path);
	} catch (error) {
		if (error.code === "ENOENT") return {
			exists: false,
			records: [],
			badLines: 0
		};
		throw error;
	}
	const records = [];
	let badLines = 0;
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		let parsed;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			badLines += 1;
			continue;
		}
		if (!isRecordShape(parsed)) {
			badLines += 1;
			continue;
		}
		const raw = parsed;
		const stamp = raw.sessionFormatVersion;
		records.push({
			at: parsed.at,
			sessionId: parsed.sessionId,
			generator: parsed.generator,
			sessionFormatVersion: typeof stamp === "number" && Number.isFinite(stamp) ? stamp : null,
			metrics: parsed.metrics,
			card: parsed.card,
			bandsFingerprint: typeof raw.bandsFingerprint === "string" ? raw.bandsFingerprint : "",
			source: raw.source === "out" ? "out" : "set"
		});
	}
	return {
		exists: true,
		records,
		badLines
	};
}
/**
* The latest baseline record: the last line. Append order is the store's
* physical truth, so this stays deterministic even under clock skew; the
* list renderer reads the same order backwards for "newest first".
*/
function latestBaseline(records) {
	return records.length > 0 ? records[records.length - 1] : null;
}
//#endregion
//#region src/attach.ts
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
/** Directory dsh-session-export writes its artifacts into, inside the session cwd. */
const TRANSCRIPTS_DIR = "dsh-transcripts";
/** The default seam over `node:fs/promises`. */
const nodeAttachIo = {
	readdir: (dir) => readdir(dir),
	writeFile: (path, data) => writeFile(path, data, "utf8"),
	rename: (from, to) => rename(from, to),
	unlink: (path) => unlink(path)
};
/**
* The id token dsh-session-export stamps into artifact filenames: the
* session id minus any `session-` prefix, first 8 characters. A local
* twin of the exporter's helper — deliberately not imported, so this
* plugin takes on no cross-package dependency for one string slice.
*/
function artifactId8(sessionId) {
	return sessionId.replace(/^session-/, "").slice(0, 8);
}
/** Length of the `YYYYMMDD-HHMMSS` timestamp slug artifact names carry. */
const SLUG_LENGTH = 15;
/** Extensions a transcript artifact can carry after the slug. */
const TRANSCRIPT_EXTENSIONS = [
	".md",
	".json",
	".html"
];
/**
* Match `name` against `<kind>-<token>-<slug><extension>`; returns the
* slug when it fits exactly, null otherwise. The exact-extension check
* keeps sidecars (`.manifest.json`) and foreign files from matching.
*/
function matchArtifactName(name, prefix, extensions) {
	if (!name.startsWith(prefix)) return null;
	const rest = name.slice(prefix.length);
	const slug = rest.slice(0, SLUG_LENGTH);
	if (!/^\d{8}-\d{6}$/.test(slug)) return null;
	if (!extensions.includes(rest.slice(SLUG_LENGTH))) return null;
	return slug;
}
/**
* The newest dsh-session-export artifact filename for one session among
* `names` (transcripts in `.md`/`.json`/`.html`, bundles in `.zip`), or
* null when the session was never exported. Fixed-width digit slugs make
* lexicographic order chronological order — no date parsing needed — and
* same-second ties (same slug, different extension) break by name so the
* pick stays deterministic.
*/
function latestExportArtifact(names, sessionId) {
	const token = artifactId8(sessionId);
	let best = null;
	for (const name of names) {
		const slug = matchArtifactName(name, `transcript-${token}-`, TRANSCRIPT_EXTENSIONS) ?? matchArtifactName(name, `bundle-${token}-`, [".zip"]);
		if (slug === null) continue;
		if (best === null || slug > best.slug || slug === best.slug && name > best.name) best = {
			name,
			slug
		};
	}
	return best === null ? null : best.name;
}
/** The companion grade-card path for one artifact: `<artifact>.grade.json`. */
function gradeCompanionPath(artifactPath) {
	return `${artifactPath}.grade.json`;
}
/** Monotonic counter so concurrent companion writes never share a temp name. */
let tempCounter = 0;
/**
* Write the grade companion next to an artifact, atomically: serialize
* to a hidden temp file in the same directory, then rename it onto the
* final name — a reader sees either the old file or the complete new
* one, never a half-written card. If the rename fails, the temp file is
* unlinked best-effort and the original error propagates. Returns the
* companion path.
*/
async function writeGradeCompanion(artifactPath, payload, io = nodeAttachIo) {
	const target = gradeCompanionPath(artifactPath);
	const temp = join(dirname(artifactPath), `.${basename(artifactPath)}.grade.tmp-${process.pid}-${++tempCounter}`);
	await io.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`);
	try {
		await io.rename(temp, target);
	} catch (error) {
		try {
			await io.unlink(temp);
		} catch {}
		throw error;
	}
	return target;
}
/**
* The newest dsh-session-export artifact path for one session under
* `dir` (normally `<session cwd>/dsh-transcripts`), or null when the
* session was never exported. A missing directory counts as
* never-exported; other read errors propagate to the caller.
*/
async function findLatestExportArtifact(dir, sessionId, io = nodeAttachIo) {
	let names;
	try {
		names = await io.readdir(dir);
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
	const name = latestExportArtifact(names, sessionId);
	return name === null ? null : join(dir, name);
}
//#endregion
//#region src/evalCommand.ts
const EVAL_USAGE = "Usage: /eval [--id <sessionId>] [--report <bundle-or-archive.zip>] [--json] [--out <path.(json|md|jsonl)>] [--attach]";
const EVAL_DIFF_USAGE = "Usage: /eval-diff <beforeSessionId> <afterSessionId> [--json]";
function id8(sessionId) {
	return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId;
}
/** The --out file format a path selects by extension; null when unsupported. */
function evalOutFormat(path) {
	const ext = extname(path).toLowerCase();
	if (ext === ".json") return "json";
	if (ext === ".md") return "md";
	if (ext === ".jsonl") return "jsonl";
	return null;
}
/** Parse /eval input; returns args or a usage-error string. */
function parseEvalArgs(rawInput) {
	const trimmed = rawInput.trim();
	if (trimmed.length === 0) return {};
	const tokens = trimmed.split(/\s+/);
	const args = {};
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if (token === void 0) break;
		if (token === "--id") {
			const value = tokens[i + 1];
			if (value === void 0 || value.startsWith("--")) return `--id requires a session id value.\n${EVAL_USAGE}`;
			if (args.sessionId !== void 0) return `--id may be given only once.\n${EVAL_USAGE}`;
			args.sessionId = value;
			i += 2;
			continue;
		}
		if (token === "--report") {
			const value = tokens[i + 1];
			if (value === void 0 || value.startsWith("--")) return `--report requires an artifact path value.\n${EVAL_USAGE}`;
			if (args.report !== void 0) return `--report may be given only once.\n${EVAL_USAGE}`;
			args.report = value;
			i += 2;
			continue;
		}
		if (token === "--out") {
			const value = tokens[i + 1];
			if (value === void 0 || value.startsWith("--")) return `--out requires a path value.\n${EVAL_USAGE}`;
			if (args.out !== void 0) return `--out may be given only once.\n${EVAL_USAGE}`;
			if (evalOutFormat(value) === null) return `--out requires a path ending in .json, .md, or .jsonl.\n${EVAL_USAGE}`;
			args.out = value;
			i += 2;
			continue;
		}
		if (token === "--attach") {
			if (args.attach === true) return `--attach may be given only once.\n${EVAL_USAGE}`;
			args.attach = true;
			i += 1;
			continue;
		}
		if (token === "--json") {
			if (args.json === true) return `--json may be given only once.\n${EVAL_USAGE}`;
			args.json = true;
			i += 1;
			continue;
		}
		return `Unknown argument: ${token}\n${EVAL_USAGE}`;
	}
	if (args.sessionId !== void 0 && args.report !== void 0) return `--id and --report are mutually exclusive.\n${EVAL_USAGE}`;
	if (args.attach === true && args.report !== void 0) return `--attach and --report are mutually exclusive.\n${EVAL_USAGE}`;
	return args;
}
/** Parse /eval-diff input; returns args or a usage-error string. */
function parseEvalDiffArgs(rawInput) {
	const tokens = rawInput.trim().split(/\s+/).filter((t) => t.length > 0);
	let json = false;
	const positional = [];
	for (const token of tokens) {
		if (token === "--json") {
			if (json) return `--json may be given only once.\n${EVAL_DIFF_USAGE}`;
			json = true;
			continue;
		}
		if (token.startsWith("--")) return `Unknown argument: ${token}\n${EVAL_DIFF_USAGE}`;
		positional.push(token);
	}
	if (positional.length !== 2) return `Expected exactly two session ids (before, after).\n${EVAL_DIFF_USAGE}`;
	const [beforeId, afterId] = positional;
	if (beforeId === afterId) return `The two session ids must differ.\n${EVAL_DIFF_USAGE}`;
	return {
		beforeId,
		afterId,
		json
	};
}
/** Render a grade card as terminal text. */
function renderCard(card, generator) {
	const lines = [`Session eval — ${id8(card.sessionId)} (${generator})`, `Overall: ${card.overall}`];
	for (const dimension of card.dimensions) lines.push(`  ${dimension.dimension.padEnd(14)} ${String(dimension.grade).padEnd(3)} ${dimension.detail}`);
	if (card.notes.length > 0) {
		lines.push("Notes:");
		for (const note of card.notes) lines.push(`  • ${note}`);
	}
	return lines.join("\n");
}
/** Render a trend report as terminal text. */
function renderTrend(report, generator) {
	const lines = [`Session diff — ${id8(report.before.sessionId)} → ${id8(report.after.sessionId)} (${generator})`, `Overall: ${report.overall} — ${report.summary}`];
	for (const delta of report.deltas) lines.push(`  ${delta.dimension.padEnd(14)} ${delta.before} → ${delta.after}   ${delta.verdict}`);
	return lines.join("\n");
}
/**
* Session-log format version from the read snapshot's header
* (`SessionHeader.version`), or null when the seam did not carry a header —
* e.g. artifact grading, where the archived JSONL has no header line.
*/
function readFormatVersion(log) {
	const version = log.session?.version;
	return typeof version === "number" && Number.isFinite(version) ? version : null;
}
async function readLog(ctx, seam, sessionIdRaw) {
	try {
		return await seam.readSession(SessionId(sessionIdRaw));
	} catch (error) {
		return `Could not read session ${id8(sessionIdRaw)}: ${error instanceof Error ? error.message : String(error)}`;
	}
}
function message$1(error) {
	return error instanceof Error ? error.message : String(error);
}
/** The workspace path-style flags resolve against: the session header cwd, else the process cwd. */
function invocationCwd(invocation) {
	const cwd = invocation.agent.session.header?.cwd;
	return typeof cwd === "string" ? cwd : process.cwd();
}
/**
* Write one grading pass to the --out path — behavior mirrors
* /eval-history --out: relative paths resolve against the session cwd,
* parent directories must already exist, existing files are overwritten,
* and failures come back as an error string instead of throwing.
*/
async function writeEvalOut(cwd, out, payload) {
	if (out === void 0) return null;
	const path = resolve(cwd, out);
	const format = evalOutFormat(path);
	if (format === null) return `--out requires a path ending in .json, .md, or .jsonl.\n${EVAL_USAGE}`;
	const content = format === "json" ? `${payload.jsonText}\n` : format === "md" ? `\`\`\`text\n${payload.displayText}\n\`\`\`\n` : `${JSON.stringify(payload.record)}\n`;
	try {
		await writeFile(path, content, "utf8");
	} catch (error) {
		return `Could not write eval report to ${path}: ${message$1(error)}`;
	}
	return null;
}
/** Execute /eval against the session-query seam or an exported artifact. */
async function executeEval(ctx, invocation, seam = ctx.sessionQuery, bands = {}, readFile = (path) => readFileSync(path), attachIo = nodeAttachIo) {
	const parsed = parseEvalArgs(invocation.rawInput);
	if (typeof parsed === "string") return {
		kind: "error",
		text: parsed
	};
	const generator = `dsh-session-eval v${VERSION}`;
	const effective = effectiveBands(bands);
	if (parsed.report !== void 0) {
		const artifact = loadReportArtifact(parsed.report, readFile);
		if (typeof artifact === "string") return {
			kind: "error",
			text: artifact
		};
		const metrics = computeMetrics(artifact.sessionId, adaptEvents(artifact.events));
		const note = `from artifact ${artifact.origin}`;
		const drift = zeroProjectionNote(artifact.events);
		const graded = gradeSession(metrics, bands);
		const card = drift === null ? graded : {
			...graded,
			notes: [...graded.notes, drift]
		};
		const displayText = `${renderCard(card, generator)}\n(${note})`;
		const jsonText = JSON.stringify({
			generator,
			sessionFormatVersion: null,
			source: note,
			metrics,
			card
		}, null, 2);
		const record = buildBaselineRecord({
			sessionId: artifact.sessionId,
			sessionFormatVersion: null,
			metrics,
			card,
			bands: effective,
			source: "out"
		});
		const outError = await writeEvalOut(invocationCwd(invocation), parsed.out, {
			jsonText,
			displayText,
			record
		});
		if (outError !== null) return {
			kind: "error",
			text: outError
		};
		if (parsed.json === true) return {
			kind: "success",
			text: jsonText
		};
		return {
			kind: "success",
			text: displayText
		};
	}
	const sessionIdRaw = parsed.sessionId ?? String(invocation.agent.session.id);
	const log = await readLog(ctx, seam, sessionIdRaw);
	if (typeof log === "string") return {
		kind: "error",
		text: log
	};
	const metrics = computeMetrics(sessionIdRaw, adaptEvents(log.events));
	const drift = zeroProjectionNote(log.events);
	const graded = gradeSession(metrics, bands);
	const card = drift === null ? graded : {
		...graded,
		notes: [...graded.notes, drift]
	};
	const formatVersion = readFormatVersion(log);
	const displayText = renderCard(card, generator);
	const jsonText = JSON.stringify({
		generator,
		sessionFormatVersion: formatVersion,
		metrics,
		card
	}, null, 2);
	const record = buildBaselineRecord({
		sessionId: sessionIdRaw,
		sessionFormatVersion: formatVersion,
		metrics,
		card,
		bands: effective,
		source: "out"
	});
	const outError = await writeEvalOut(invocationCwd(invocation), parsed.out, {
		jsonText,
		displayText,
		record
	});
	if (outError !== null) return {
		kind: "error",
		text: outError
	};
	let attachPath = null;
	let attachNote = null;
	if (parsed.attach === true) {
		const sessionCwd = typeof log.session?.cwd === "string" ? log.session.cwd : invocationCwd(invocation);
		const transcriptsDir = join(sessionCwd, TRANSCRIPTS_DIR);
		let artifactPath;
		try {
			artifactPath = await findLatestExportArtifact(transcriptsDir, sessionIdRaw, attachIo);
		} catch (error) {
			return {
				kind: "error",
				text: `Could not scan ${transcriptsDir}: ${message$1(error)}`
			};
		}
		if (artifactPath === null) attachNote = `no dsh-session-export artifact found for session ${artifactId8(sessionIdRaw)}; run /transcript first — the grade card was printed above`;
		else {
			const payload = {
				generator,
				sessionFormatVersion: formatVersion,
				sessionId: sessionIdRaw,
				metrics,
				card,
				bandsFingerprint: bandsFingerprint(effective),
				at: (/* @__PURE__ */ new Date()).toISOString()
			};
			try {
				attachPath = await writeGradeCompanion(artifactPath, payload, attachIo);
			} catch (error) {
				return {
					kind: "error",
					text: `Could not write grade companion to ${gradeCompanionPath(artifactPath)}: ${message$1(error)}`
				};
			}
			attachNote = `Grade companion written → ${attachPath}`;
		}
	}
	if (parsed.json === true) {
		const body = parsed.attach === true ? {
			generator,
			sessionFormatVersion: formatVersion,
			metrics,
			card,
			attach: attachPath
		} : {
			generator,
			sessionFormatVersion: formatVersion,
			metrics,
			card
		};
		return {
			kind: "success",
			text: JSON.stringify(body, null, 2)
		};
	}
	return {
		kind: "success",
		text: attachNote === null ? displayText : `${displayText}\n${attachNote}`
	};
}
/** Execute /eval-diff against the session-query seam. */
async function executeEvalDiff(ctx, invocation, seam = ctx.sessionQuery) {
	const parsed = parseEvalDiffArgs(invocation.rawInput);
	if (typeof parsed === "string") return {
		kind: "error",
		text: parsed
	};
	const beforeLog = await readLog(ctx, seam, parsed.beforeId);
	if (typeof beforeLog === "string") return {
		kind: "error",
		text: beforeLog
	};
	const afterLog = await readLog(ctx, seam, parsed.afterId);
	if (typeof afterLog === "string") return {
		kind: "error",
		text: afterLog
	};
	const report = compareSessions(computeMetrics(parsed.beforeId, adaptEvents(beforeLog.events)), computeMetrics(parsed.afterId, adaptEvents(afterLog.events)));
	if (parsed.json === true) return {
		kind: "success",
		text: JSON.stringify({
			generator: "dsh-session-eval v0.7.1",
			report
		}, null, 2)
	};
	return {
		kind: "success",
		text: renderTrend(report, "dsh-session-eval v0.7.1")
	};
}
//#endregion
//#region src/historyCommand.ts
/**
* `/eval-history` — grade the last N sessions in this workspace and show the trend.
*
* Completes the regression-tracking story: `/eval-diff` compares two sessions
* you already know about; this command finds them for you (via
* `ctx.sessionQuery.listSessions()`, same seam as `/archive` in
* dsh-session-export) and answers "is the trend improving?" out of the box.
*
* `--out` persists the report: Markdown (the fenced terminal card) or JSON
* payload as before, plus a `.csv` path that writes the one-row-per-session
* history matrix (see {@link renderHistoryCsv}) for spreadsheets and pandas.
*
* @module dsh-session-eval/historyCommand
*/
const EVAL_HISTORY_USAGE = "Usage: /eval-history [N] [--json] [--out PATH] [--since 24h|7d|30d]  (N = last N sessions, 1-20, default 5; --since grades only sessions whose latest activity falls inside the window)";
/** Parse /eval-history input; returns args or a usage-error string. */
function parseEvalHistoryArgs(rawInput) {
	const tokens = rawInput.trim().split(/\s+/).filter((t) => t.length > 0);
	let count = 5;
	let json = false;
	let sawCount = false;
	let out;
	let since;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--since") {
			if (since !== void 0) return `--since may be given only once.\n${EVAL_HISTORY_USAGE}`;
			const value = tokens[++i];
			const match = /^(\d+)(h|d)$/.exec(value ?? "");
			if (!match) return `--since needs a window like 24h or 7d.\n${EVAL_HISTORY_USAGE}`;
			const amount = Number(match[1]);
			if (amount < 1 || amount > 365) return `--since window is out of range.\n${EVAL_HISTORY_USAGE}`;
			since = {
				label: value,
				ms: amount * (match[2] === "h" ? 36e5 : 864e5)
			};
			continue;
		}
		if (token === "--out") {
			if (out !== void 0) return `--out may be given only once.\n${EVAL_HISTORY_USAGE}`;
			const path = tokens[++i];
			if (!path || path.startsWith("--")) return `--out requires a path.\n${EVAL_HISTORY_USAGE}`;
			out = path;
			continue;
		}
		if (token === "--json") {
			if (json) return `--json may be given only once.\n${EVAL_HISTORY_USAGE}`;
			json = true;
			continue;
		}
		if (token.startsWith("--")) return `Unknown argument: ${token}\n${EVAL_HISTORY_USAGE}`;
		if (sawCount) return `Expected at most one count argument.\n${EVAL_HISTORY_USAGE}`;
		if (!/^\d+$/.test(token)) return `N must be a positive integer.\n${EVAL_HISTORY_USAGE}`;
		const value = Number(token);
		if (value < 1 || value > 20) return `N must be between 1 and 20.\n${EVAL_HISTORY_USAGE}`;
		count = value;
		sawCount = true;
	}
	return {
		count,
		json,
		...out !== void 0 ? { out } : {},
		...since !== void 0 ? { since } : {}
	};
}
function toMillis(createdAt) {
	if (typeof createdAt === "number" && Number.isFinite(createdAt)) return createdAt;
	if (typeof createdAt === "string") {
		const parsed = Date.parse(createdAt);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}
function stamp(ms) {
	if (ms === null) return "?";
	return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}
/** CSV columns of the `--out <path.csv>` history matrix (stable interop surface). */
const HISTORY_CSV_COLUMNS = [
	"sessionId",
	"at",
	"overall",
	"reliability",
	"reask",
	"toolLoad",
	"evidenceOrder",
	"toolErrorRate",
	"correctionRate",
	"toolLoadValue",
	"answerBeforeEvidenceRate"
];
/** Quote one CSV cell per RFC 4180: only when it carries a comma, quote, or newline. */
function csvCell(value) {
	if (/[",\r\n]/.test(value)) return `"${value.replaceAll("\"", "\"\"")}"`;
	return value;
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
function renderHistoryCsv(report) {
	const rows = [[...HISTORY_CSV_COLUMNS]];
	for (const entry of report.entries) {
		const grade = (dimension) => {
			const found = entry.card.dimensions.find((d) => d.dimension === dimension);
			return String(found?.grade ?? "n/a");
		};
		rows.push([
			entry.sessionId,
			entry.createdAt === null ? "" : new Date(entry.createdAt).toISOString(),
			String(entry.card.overall),
			grade("Reliability"),
			grade("Re-ask"),
			grade("Tool load"),
			grade("Evidence order"),
			String(entry.metrics.toolErrorRate),
			String(entry.metrics.correctionRate),
			String(entry.metrics.toolLoad),
			String(entry.metrics.answerBeforeEvidenceRate)
		]);
	}
	return rows.map((row) => row.map(csvCell).join(",")).join("\n");
}
/** Render a history report as terminal text. */
function renderHistory(report) {
	const lines = [];
	if (report.entries.length === 0) {
		if (report.sinceLabel !== void 0) return `No sessions with activity in the last ${report.sinceLabel} in this workspace; nothing to grade.`;
		return "No sessions found in this workspace; nothing to grade.";
	}
	lines.push(`Session history — last ${report.entries.length} in this workspace`);
	for (const entry of report.entries) {
		const m = entry.metrics;
		lines.push(`  ${stamp(entry.createdAt)}  ${id8(entry.sessionId)}  ${String(entry.card.overall).padEnd(2)}  ${m.userTurns} turns, ${m.toolCalls} tools`);
	}
	const trend = report.trend;
	if (trend !== null) lines.push(`Trend (first → last): ${trend.overall} — ${trend.summary}`);
	return lines.join("\n");
}
/** Execute /eval-history against the session-query seam. */
async function executeEvalHistory(ctx, invocation, seam = ctx.sessionQuery, bands = {}) {
	const parsed = parseEvalHistoryArgs(invocation.rawInput);
	if (typeof parsed === "string") return {
		kind: "error",
		text: parsed
	};
	const ownCwd = invocation.agent.session.header?.cwd;
	let records;
	try {
		records = await seam.listSessions();
	} catch (error) {
		return {
			kind: "error",
			text: `Could not list sessions: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	const headers = records.map((record) => record.header).filter((header) => header != null).filter((header) => ownCwd === void 0 || header.cwd === ownCwd).map((header) => ({
		id: String(header.id),
		createdAt: toMillis(header.createdAt)
	})).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
	const activityCache = /* @__PURE__ */ new Map();
	let recent = headers.slice(-parsed.count);
	if (parsed.since !== void 0) {
		const cutoff = Date.now() - parsed.since.ms;
		const chosen = [];
		for (let i = headers.length - 1; i >= 0 && chosen.length < parsed.count; i--) {
			const header = headers[i];
			let log;
			try {
				log = await seam.readSession(SessionId(header.id));
			} catch (error) {
				return {
					kind: "error",
					text: `Could not read session ${id8(header.id)}: ${error instanceof Error ? error.message : String(error)}`
				};
			}
			activityCache.set(header.id, log.events);
			if (adaptEvents(log.events).reduce((max, event) => Math.max(max, event.time), Number.NEGATIVE_INFINITY) >= cutoff) chosen.unshift(header);
		}
		recent = chosen;
	}
	const entries = [];
	for (const header of recent) {
		const cached = activityCache.get(header.id);
		let events;
		if (cached !== void 0) events = cached;
		else try {
			events = (await seam.readSession(SessionId(header.id))).events;
		} catch (error) {
			return {
				kind: "error",
				text: `Could not read session ${id8(header.id)}: ${error instanceof Error ? error.message : String(error)}`
			};
		}
		const metrics = computeMetrics(header.id, adaptEvents(events));
		entries.push({
			sessionId: header.id,
			createdAt: header.createdAt,
			metrics,
			card: gradeSession(metrics, bands)
		});
	}
	const report = {
		entries,
		trend: entries.length >= 2 ? compareSessions(entries[0].metrics, entries[entries.length - 1].metrics) : null,
		...parsed.since !== void 0 ? { sinceLabel: parsed.since.label } : {}
	};
	const text = parsed.json ? JSON.stringify({
		generator: `dsh-session-eval v${VERSION}`,
		report
	}, null, 2) : renderHistory(report);
	if (parsed.out !== void 0) {
		const path = resolve(typeof ownCwd === "string" ? ownCwd : process.cwd(), parsed.out);
		try {
			const output = /\.csv$/i.test(path) ? renderHistoryCsv(report) : parsed.json ? text : `\`\`\`text\n${text}\n\`\`\``;
			await writeFile(path, `${output}\n`, "utf8");
		} catch (error) {
			return {
				kind: "error",
				text: `Could not write history report to ${path}: ${error instanceof Error ? error.message : String(error)}`
			};
		}
	}
	return {
		kind: "success",
		text
	};
}
//#endregion
//#region src/baselineCommand.ts
const EVAL_BASELINE_USAGE = "Usage: /eval-baseline set [--id <sessionId>] | compare [--id <sessionId>] | list [N] | clear";
/** Parse /eval-baseline input; returns args or a usage-error string. */
function parseEvalBaselineArgs(rawInput) {
	const tokens = rawInput.trim().split(/\s+/).filter((t) => t.length > 0);
	if (tokens.length === 0) return `Expected a subcommand: set, compare, list, or clear.\n${EVAL_BASELINE_USAGE}`;
	const subcommand = tokens[0];
	if (subcommand === "set" || subcommand === "compare") {
		let sessionId;
		let i = 1;
		while (i < tokens.length) {
			const token = tokens[i];
			if (token === "--id") {
				const value = tokens[i + 1];
				if (value === void 0 || value.startsWith("--")) return `--id requires a session id value.\n${EVAL_BASELINE_USAGE}`;
				if (sessionId !== void 0) return `--id may be given only once.\n${EVAL_BASELINE_USAGE}`;
				sessionId = value;
				i += 2;
				continue;
			}
			return `Unknown argument: ${token}\n${EVAL_BASELINE_USAGE}`;
		}
		return subcommand === "set" ? {
			action: "set",
			...sessionId !== void 0 ? { sessionId } : {}
		} : {
			action: "compare",
			...sessionId !== void 0 ? { sessionId } : {}
		};
	}
	if (subcommand === "list") {
		let count = 5;
		let sawCount = false;
		for (let i = 1; i < tokens.length; i++) {
			const token = tokens[i];
			if (token.startsWith("--")) return `Unknown argument: ${token}\n${EVAL_BASELINE_USAGE}`;
			if (sawCount) return `Expected at most one count argument.\n${EVAL_BASELINE_USAGE}`;
			if (!/^\d+$/.test(token)) return `N must be a positive integer.\n${EVAL_BASELINE_USAGE}`;
			const value = Number(token);
			if (value < 1 || value > 20) return `N must be between 1 and 20.\n${EVAL_BASELINE_USAGE}`;
			count = value;
			sawCount = true;
		}
		return {
			action: "list",
			count
		};
	}
	if (subcommand === "clear") {
		if (tokens.length > 1) return `Unknown argument: ${tokens[1]}\n${EVAL_BASELINE_USAGE}`;
		return { action: "clear" };
	}
	return `Expected a subcommand: set, compare, list, or clear.\n${EVAL_BASELINE_USAGE}`;
}
function message(error) {
	return error instanceof Error ? error.message : String(error);
}
/** `v3` for a known header version, `unknown` when the seam carried none. */
function formatVersionLabel(version) {
	return version === null ? "unknown" : `v${version}`;
}
/** Local timestamp rendering for ISO `at` stamps (mirrors /eval-history). */
function stampIso(at) {
	const ms = Date.parse(at);
	if (!Number.isFinite(ms)) return "?";
	return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}
async function readSeamSession(seam, sessionIdRaw) {
	try {
		return await seam.readSession(SessionId(sessionIdRaw));
	} catch (error) {
		return `Could not read session ${id8(sessionIdRaw)}: ${message(error)}`;
	}
}
/** Grade one session through the seam, with the zero-projection guard applied. */
async function gradeSeamSession(seam, sessionIdRaw, bands) {
	const log = await readSeamSession(seam, sessionIdRaw);
	if (typeof log === "string") return log;
	const metrics = computeMetrics(sessionIdRaw, adaptEvents(log.events));
	const drift = zeroProjectionNote(log.events);
	const graded = gradeSession(metrics, bands);
	return {
		metrics,
		card: drift === null ? graded : {
			...graded,
			notes: [...graded.notes, drift]
		},
		formatVersion: readFormatVersion(log),
		drift
	};
}
async function runSet(seam, sessionIdRaw, storePath, bands, effective, io) {
	const graded = await gradeSeamSession(seam, sessionIdRaw, bands);
	if (typeof graded === "string") return {
		kind: "error",
		text: graded
	};
	const record = buildBaselineRecord({
		sessionId: sessionIdRaw,
		sessionFormatVersion: graded.formatVersion,
		metrics: graded.metrics,
		card: graded.card,
		bands: effective
	});
	try {
		await appendBaselineRecord(storePath, record, io);
	} catch (error) {
		return {
			kind: "error",
			text: `Could not write baseline record to ${storePath}: ${message(error)}`
		};
	}
	return {
		kind: "success",
		text: `Baseline saved — ${id8(sessionIdRaw)} · Overall ${record.card.overall} · ${record.generator} · session format ${formatVersionLabel(record.sessionFormatVersion)}\n→ ${storePath}`
	};
}
async function runCompare(seam, sessionIdRaw, storePath, bands, effective, io) {
	let load;
	try {
		load = await loadBaselineRecords(storePath, io);
	} catch (error) {
		return {
			kind: "error",
			text: `Could not read baseline store ${storePath}: ${message(error)}`
		};
	}
	if (!load.exists || load.records.length === 0) return {
		kind: "error",
		text: `No baseline recorded yet — run /eval-baseline set first (${storePath}).`
	};
	const baseline = latestBaseline(load.records);
	const graded = await gradeSeamSession(seam, sessionIdRaw, bands);
	if (typeof graded === "string") return {
		kind: "error",
		text: graded
	};
	const generator = `dsh-session-eval v${VERSION}`;
	const fingerprint = bandsFingerprint(effective);
	const crossVersion = baseline.generator !== generator || baseline.bandsFingerprint !== fingerprint || baseline.sessionFormatVersion !== graded.formatVersion;
	const lines = [];
	if (crossVersion) lines.push(`Warning: baseline recorded under ${baseline.generator} / bands ${baseline.bandsFingerprint || "unknown"} / format ${formatVersionLabel(baseline.sessionFormatVersion)}, current ${generator} / bands ${fingerprint} / format ${formatVersionLabel(graded.formatVersion)}; comparison crosses versions.`);
	if (graded.drift !== null) lines.push(`Note: ${graded.drift}`);
	const report = compareSessions(baseline.metrics, graded.metrics);
	lines.push(`Baseline comparison — ${id8(baseline.sessionId)} → ${id8(sessionIdRaw)} · baseline of ${stampIso(baseline.at)} (${generator})`);
	lines.push(`Overall: ${report.overall} — ${report.summary}`);
	for (const delta of report.deltas) lines.push(`  ${delta.dimension.padEnd(14)} ${delta.before} → ${delta.after}  (${formatDimensionChange(delta.dimension, delta.change)})  ${delta.verdict}`);
	return {
		kind: "success",
		text: lines.join("\n")
	};
}
async function runList(storePath, io, count) {
	let load;
	try {
		load = await loadBaselineRecords(storePath, io);
	} catch (error) {
		return {
			kind: "error",
			text: `Could not read baseline store ${storePath}: ${message(error)}`
		};
	}
	if (!load.exists || load.records.length === 0) return {
		kind: "success",
		text: "No baseline records yet — run /eval-baseline set first."
	};
	const shown = [...load.records].reverse().slice(0, count);
	const lines = [`Baseline records — ${load.records.length} stored, showing ${shown.length} (newest first)`];
	for (const record of shown) lines.push(`  ${stampIso(record.at)}  ${id8(record.sessionId)}  ${String(record.card.overall).padEnd(3)}  ${record.generator}`);
	return {
		kind: "success",
		text: lines.join("\n")
	};
}
async function runClear(storePath, io) {
	let load;
	try {
		load = await loadBaselineRecords(storePath, io);
	} catch (error) {
		return {
			kind: "error",
			text: `Could not read baseline store ${storePath}: ${message(error)}`
		};
	}
	if (!load.exists) return {
		kind: "success",
		text: `No baseline store at ${storePath} — nothing to clear.`
	};
	try {
		await io.unlink(storePath);
	} catch (error) {
		return {
			kind: "error",
			text: `Could not delete baseline store ${storePath}: ${message(error)}`
		};
	}
	const badNote = load.badLines > 0 ? ` (${load.badLines} unparseable line(s) included)` : "";
	return {
		kind: "success",
		text: `Cleared baseline store — deleted ${load.records.length} record(s) from ${storePath}${badNote}.`
	};
}
/**
* Execute /eval-baseline against the session-query seam and the workspace
* baseline store. The store directory is the session's cwd (falling back to
* the process cwd), the same workspace a `/eval-history --out` file lands in.
*/
async function executeEvalBaseline(ctx, invocation, seam = ctx.sessionQuery, bands = {}, io = nodeBaselineIo) {
	const parsed = parseEvalBaselineArgs(invocation.rawInput);
	if (typeof parsed === "string") return {
		kind: "error",
		text: parsed
	};
	const headerCwd = invocation.agent.session.header?.cwd;
	const storePath = resolveBaselinePath(typeof headerCwd === "string" ? headerCwd : process.cwd());
	const effective = effectiveBands(bands);
	switch (parsed.action) {
		case "set": return runSet(seam, parsed.sessionId ?? String(invocation.agent.session.id), storePath, bands, effective, io);
		case "compare": return runCompare(seam, parsed.sessionId ?? String(invocation.agent.session.id), storePath, bands, effective, io);
		case "list": return runList(storePath, io, parsed.count);
		case "clear": return runClear(storePath, io);
	}
}
//#endregion
//#region src/config.ts
/**
* Plugin config parsing for dsh-session-eval.
*
* The config block lives under the plugin's node in the host config tree, so
* it is naturally per-profile: each profile can grade against its own bands.
*
* Shape (#1):
*
* ```yaml
* session-eval:
*   gradeBands:
*     reliability: [4, 8, 15, 30]     # tool error-rate percent, A–D upper bounds
*     reask: [0, 2, 4, 8]             # corrections per 10 user turns
*     toolLoad: [0.1, 0.5, 8, 20]     # tool calls per turn: [lowC, lowB, highC, highD]
*     evidenceOrder: [10, 30, 50, 70] # answered-before-evidence percent, A–D upper bounds
* ```
*
* Unknown keys, wrong arity, non-numeric, negative or non-ascending values
* fail fast with a readable error — a silent fallback would grade sessions
* against bands nobody chose.
*
* @module dsh-session-eval/config
*/
const DIMENSIONS = [
	"reliability",
	"reask",
	"toolLoad",
	"evidenceOrder"
];
const SHAPE = "4 ascending numbers: reliability = tool error-rate percent A–D upper bounds, reask = corrections per 10 user turns, toolLoad = [lowC, lowB, highC, highD] tool calls per turn, evidenceOrder = answered-before-evidence percent A–D upper bounds";
function parseDimension(dimension, raw) {
	const where = `gradeBands.${dimension}`;
	if (raw.length !== 4) throw new Error(`${where} needs exactly ${SHAPE}`);
	const values = raw.map((entry) => {
		if (typeof entry !== "number" || !Number.isFinite(entry)) throw new Error(`${where} entries must each be a finite number (${SHAPE})`);
		return entry;
	});
	for (const value of values) if (value < 0) throw new Error(`${where} entries must not be negative (${SHAPE})`);
	for (let i = 1; i < values.length; i++) if (values[i] <= values[i - 1]) throw new Error(`${where} entries must be strictly ascending (${SHAPE})`);
	return values;
}
/**
* Parse the plugin config into grade bands. Returns the defaults unchanged
* when nothing is configured; throws a readable Error on any invalid input.
*/
function parseGradeBands(config) {
	if (config === void 0 || config === null) return DEFAULT_GRADE_BANDS;
	if (typeof config !== "object") throw new Error("session-eval config must be a mapping");
	const root = config;
	for (const key of Object.keys(root)) if (key !== "gradeBands") throw new Error(`Unknown session-eval config key "${key}" — only "gradeBands" is read`);
	const raw = root.gradeBands;
	if (raw === void 0) return DEFAULT_GRADE_BANDS;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("session-eval gradeBands must be a mapping");
	const overrides = {};
	for (const key of Object.keys(raw)) if (!DIMENSIONS.includes(key)) throw new Error(`Unknown gradeBands dimension "${key}" — expected one of ${DIMENSIONS.join(", ")}`);
	for (const dimension of DIMENSIONS) {
		const entry = raw[dimension];
		if (entry !== void 0) overrides[dimension] = parseDimension(dimension, entry);
	}
	const quad = (dimension) => overrides[dimension];
	const reliability = overrides.reliability !== void 0 ? overrides.reliability.map((v) => v / 100) : DEFAULT_GRADE_BANDS.reliability;
	const evidenceOrder = overrides.evidenceOrder !== void 0 ? overrides.evidenceOrder.map((v) => v / 100) : DEFAULT_GRADE_BANDS.evidenceOrder;
	return {
		reliability,
		reask: overrides.reask !== void 0 ? quad("reask") : DEFAULT_GRADE_BANDS.reask,
		toolLoad: overrides.toolLoad !== void 0 ? quad("toolLoad") : DEFAULT_GRADE_BANDS.toolLoad,
		evidenceOrder
	};
}
//#endregion
//#region src/index.ts
const name = "session-eval";
const inject = ["commands", "sessionQuery"];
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
function apply(ctx, config) {
	const bands = parseGradeBands(config);
	ctx.effect(function* () {
		yield ctx.commands.register({
			name: "eval",
			description: "Print a deterministic grade card for this session (or another via --id): reliability, re-ask, tool load, evidence order",
			input: { hint: "[--id <sessionId>] [--json] [--out <path>] [--attach]" },
			handler: (invocation) => executeEval(ctx, invocation, void 0, bands)
		});
		yield ctx.commands.register({
			name: "eval-diff",
			description: "Compare two sessions (before, after) and report which dimensions improved or regressed",
			input: { hint: "<beforeSessionId> <afterSessionId> [--json]" },
			handler: (invocation) => executeEvalDiff(ctx, invocation)
		});
		yield ctx.commands.register({
			name: "eval-history",
			description: "Grade the last N sessions in this workspace (default 5) and show whether the trend is improving",
			input: { hint: "[N] [--json] [--out PATH] [--since 24h|7d|30d]" },
			handler: (invocation) => executeEvalHistory(ctx, invocation, void 0, bands)
		});
		yield ctx.commands.register({
			name: "eval-baseline",
			description: "Save a grade baseline for this workspace (set), compare against it (compare), list records (list), or clear the store (clear)",
			input: { hint: "set|compare|list|clear [--id <sessionId>]" },
			handler: (invocation) => executeEvalBaseline(ctx, invocation, void 0, bands)
		});
	}, "session-eval lifecycle");
}
//#endregion
export { BASELINE_DIR, BASELINE_FILE, EVAL_BASELINE_USAGE, EVAL_DIFF_USAGE, EVAL_HISTORY_USAGE, EVAL_USAGE, TRANSCRIPTS_DIR, VERSION, adaptEvents, appendBaselineRecord, apply, artifactId8, bandsFingerprint, buildBaselineRecord, compareSessions, computeMetrics, effectiveBands, executeEval, executeEvalBaseline, executeEvalDiff, executeEvalHistory, findLatestExportArtifact, formatDimensionChange, gradeCompanionPath, gradeSession, id8, inject, latestBaseline, latestExportArtifact, loadBaselineRecords, name, nodeAttachIo, nodeBaselineIo, parseEvalArgs, parseEvalBaselineArgs, parseEvalDiffArgs, parseEvalHistoryArgs, readFormatVersion, renderCard, renderHistory, renderHistoryCsv, renderTrend, resolveBaselinePath, writeGradeCompanion, zeroProjectionNote };
