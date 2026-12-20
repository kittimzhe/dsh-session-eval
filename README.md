# dsh-session-eval

English | [中文](README.zh.md)

[![npm](https://img.shields.io/npm/v/dsh-session-eval)](https://www.npmjs.com/package/dsh-session-eval)
[![npm downloads](https://img.shields.io/npm/dw/dsh-session-eval)](https://www.npmjs.com/package/dsh-session-eval)
[![tests](https://github.com/kittimzhe/dsh-session-eval/actions/workflows/test.yml/badge.svg)](https://github.com/kittimzhe/dsh-session-eval/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Retrospective evaluation for DeepSeek Harness agent sessions** — deterministic grade cards computed from sessions that already happened, plus cross-session regression diffs that answer *"did my agent get better or worse after that plugin / prompt / model change?"*

No benchmark suites to author. No LLM judges. No new runs. Every grade is a fixed, documented threshold over persisted session logs — fully reproducible.

## Install

**Requirements**: Node.js 20 or 22 · a DeepSeek Harness profile that mounts the `commands` and `sessionQuery` services (the shipped `web` / `agent` profiles qualify).

```bash
dsh plugin --profile web add dsh-session-eval
```

Or from GitHub:

```bash
dsh plugin --profile web add github:kittimzhe/dsh-session-eval
```

The bundle overlay mounts `/eval`, `/eval-diff`, `/eval-history`, and `/eval-baseline`. If you maintain your own `cordis.patch.yml`, keep this row:

```yaml
- insert:
    - id: session-eval
      name: 'dsh-session-eval'
```

## Try it once

In DeepSeek Harness:

```text
/eval
```

```text
Session eval — a1b2c3d4… (dsh-session-eval v0.6.0)
Overall: A
  Reliability    A    2/87 tool results errored (2.3%)
  Re-ask         A    1 re-ask signal(s) over 23 turns (0.4/10 turns)
  Tool load      B    3.8 tool calls per turn
  Evidence order A    1/18 turns answered before evidence (5.6%)
Notes:
  • Wall time 41.2 min over 23 turns.
```

## The measurement layer of the session toolchain

| Plugin | Layer | Answers |
|---|---|---|
| [`dsh-session-export`](https://www.npmjs.com/package/dsh-session-export) | Evidence | "What exactly happened in this session?" |
| [`dsh-session-recall`](https://www.npmjs.com/package/dsh-session-recall) | Memory | "What did I do before, and where is it?" |
| **`dsh-session-eval`** | **Measurement** | **"Was that session good? Is the trend improving?"** |

All three read through the same trusted `ctx.sessionQuery` seam, so any persistence backend (JSONL or SQLite) works without touching raw artifacts.

### Evidence-handoff closure (#8)

`/eval --report` grades straight from an artifact `dsh-session-export` already wrote — no session id to copy, and it works after the session is gone from the store:

```
recall "resume template font"
→ session session-ca62e005-… · report /proj/dsh-transcripts/bundle-ca62e005-20261104-120000.zip

/eval --report /proj/dsh-transcripts/bundle-ca62e005-20261104-120000.zip
```

Bundle ZIPs (the nested `archive.zip` raw JSONL) and raw `/archive` ZIPs are both accepted. The JSONL inside is the canonical event log — the same bytes `readSession` returns — so `--report` grades **identically** to `/eval --id` (verified by a round-trip test against the real `dsh-session-export` writer). `--id` and `--report` are mutually exclusive.

## Baselines & format guardrails

`/eval-baseline` pins grade cards per workspace and compares later sessions against them:

```
/eval-baseline set            # grade the current session, save it as the baseline
/eval-baseline compare        # grade the current session, diff vs the latest baseline
/eval-baseline list 10        # newest-first list of saved records (default 5)
/eval-baseline clear          # delete the store (prints how many records it removed)
```

`set` and `compare` accept `--id <sessionId>` to grade another session, with the same default-to-current-session semantics as `/eval`. Records live in `<session cwd>/.dsh-evals/baseline.jsonl` — one JSON line per record, append-only. Each record carries the timestamp, session id, full metrics, the complete grade card, the generator version (`dsh-session-eval v…`), the session format version, and a fingerprint of the grade bands that were active when it was written (sha256 over version + bands, 16 hex — a `gradeBands` config change is therefore visible to `compare`). The store is read defensively: unparseable lines are skipped and counted, never fatal.

`compare` reuses `/eval-diff`'s noise-tolerant comparison, so a ±2pp error-rate wiggle is `flat`, not a regression; per-dimension verdicts come with the signed delta against the baseline (percentage points for Reliability, raw metric units for the others).

Three guardrails keep the numbers honest:

- **Version stamping**: `/eval --json` and `--id` outputs carry a top-level `sessionFormatVersion` read from the session header (null when unavailable — including every `--report` grade, since an archived JSONL has no header).
- **Zero-projection warning**: when a raw log has events but none of them project into the evaluation vocabulary, the card says so — *"Projected 0 events from a non-empty log; session format may have drifted from what this version understands"* — instead of silently grading zeros.
- **Cross-version comparison warning**: `/eval-baseline compare` prints *"baseline recorded under …, current …; comparison crosses versions"* before its verdict whenever the recorded generator version, bands fingerprint, or session format version differs from the current run — the comparison still runs, but you can't mistake it for an apples-to-apples one.

## Interop & export

A grade can leave the terminal in three shapes. `/eval --out <path>` persists a single grading pass — the extension picks the format, and the terminal output is unchanged (still the text card, or JSON with `--json`):

| Extension | File content |
|---|---|
| `.json` | The exact `--json` object — `generator`, `sessionFormatVersion`, `metrics`, `card` |
| `.md` | The text grade card in a fenced Markdown block, same style as `/eval-history --out … .md` |
| `.jsonl` | One line in the baseline-record schema — the stable interop contract, detailed below |

The `.jsonl` line is the promise: it is field-for-field the record `/eval-baseline set` appends to `<cwd>/.dsh-evals/baseline.jsonl`, so exported lines merge into a store, load back through the same reader, and parse with anything that reads JSON lines.

| Field | Meaning |
|---|---|
| `at` | ISO-8601 timestamp of the grading pass |
| `sessionId` | The session that was graded |
| `generator` | `dsh-session-eval v<version>` — who wrote the record |
| `sessionFormatVersion` | Session-header format version, `null` when unavailable (always for `--report` grades) |
| `metrics` | The full deterministic metrics object |
| `card` | The full grade card — Overall, every dimension, notes |
| `bandsFingerprint` | sha256 fingerprint (16 hex) of the version + effective grade bands |
| `source` | `"out"` when `/eval --out` wrote the line, `"set"` when `/eval-baseline set` did |

Unsupported extensions are rejected before grading starts; relative paths resolve against the current session workspace; parent directories must already exist; existing files are overwritten — the same rules `/eval-history --out` has always followed. `--out` combines with `--id`, `--report`, `--json`, and `--attach`.

`/eval --attach` closes the loop on disk. After grading (this session, or another via `--id`), it locates the newest dsh-session-export artifact for that session under its own `<cwd>/dsh-transcripts/` — `transcript-<id8>-YYYYMMDD-HHMMSS.(md|json|html)` or `bundle-<id8>-YYYYMMDD-HHMMSS.zip`, newest timestamp slug wins — and writes a companion `<artifact>.grade.json` beside it, atomically (temp file + rename, so a reader never sees a half-written card). The companion carries `generator`, `sessionFormatVersion`, `sessionId`, `metrics`, `card`, `bandsFingerprint`, `at`: the evidence report and its grade card sit side by side in `dsh-transcripts/`. If the session was never exported, the grade still completes and the output points you at `/transcript` instead of erroring. `--attach` combines with `--id`, `--out`, and `--json` (which reports the companion path as an `attach` field); it cannot combine with `--report`, since an artifact grade carries no session header to locate the workspace.

`/eval-history --out <path.csv>` writes the history as a CSV matrix — one row per session, UTF-8, RFC-4180 quoting (commas, quotes, newlines), header row always present — so spreadsheets and `pandas.read_csv` consume it directly:

| Column | Content |
|---|---|
| `sessionId` | Session id |
| `at` | Session creation time, ISO-8601 UTC (empty when unknown) |
| `overall`, `reliability`, `reask`, `toolLoad`, `evidenceOrder` | Grade letters — `A`–`E`, or `n/a` |
| `toolErrorRate` | Tool error rate, fraction 0–1 |
| `correctionRate` | Correction signals per 10 user turns |
| `toolLoadValue` | Tool calls per turn (the `toolLoad` *value*; the bare name is already the grade-letter column) |
| `answerBeforeEvidenceRate` | Answered-before-evidence rate, fraction 0–1 |

A `.csv` path selects the matrix regardless of `--json`, which still governs the terminal output. `/eval-diff` deliberately has no `--out`: its verdicts are for reading now, and persisting them is a separate design call (copying the `--json` output is always available).

### Where this sits among evaluation tools

| | [deepeval](https://github.com/confident-ai/deepeval) | [promptfoo](https://www.promptfoo.dev/) | [Inspect](https://inspect.aisi.org.uk/) | `dsh-session-eval` |
|---|---|---|---|---|
| Evaluates | Authored test cases / datasets | Prompt–provider matrices over authored cases | Constructed tasks with datasets, agents, scorers | Real sessions that already happened |
| Setup cost | Write cases, choose metrics | Write prompts, vars, assertions | Write tasks, solvers, scorers, sandboxes | None — read existing logs |
| Judge | Mostly LLM-as-a-judge | Deterministic assertions, optional model-graded | Model-based and programmatic scorers | Fixed thresholds, deterministic |
| Best at | Pre-deploy unit tests for LLM apps | Pre-deploy prompt/model comparison | Pre-deploy capability & agent evals | Retrospective regression tracking over real work |

One line: they run author-constructed cases before you deploy; dsh-session-eval looks back at the sessions you already ran — zero marginal cost, zero authoring, reproducible forever. The tools are complementary: benchmark suites catch what you predicted; this catches what actually happened.

## Contributing

- **Local dev**: `npm ci && npm run typecheck && npm test && npm run bundle` (Node 20 or 22).
- **Start in the source**: [`src/grade.ts`](src/grade.ts) (thresholds, grade cards), [`src/metrics.ts`](src/metrics.ts) (metric extraction), [`src/trend.ts`](src/trend.ts) (`/eval-history` trend logic). See [CONTRIBUTING.md](CONTRIBUTING.md) for the source map and first-PR suggestions.
- **Open gaps**: [#1](https://github.com/kittimzhe/dsh-session-eval/issues/1) (configurable thresholds) and [#2](https://github.com/kittimzhe/dsh-session-eval/issues/2) (`/eval-history --since`) shipped in v0.3.0 — browse [issues labeled `good first issue`](https://github.com/kittimzhe/dsh-session-eval/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
- **Rules**: behavior changes need tests; doc changes must update `README.md` and `README.zh.md` in sync; version releases belong to the maintainer. Details: [CONTRIBUTING.md](CONTRIBUTING.md).

## How it differs from benchmark-style evaluation

| | `dsh-eval` (benchmark) | `dsh-session-eval` (this) |
|---|---|---|
| Evaluates | Runs you launch ahead of time | Sessions that already happened |
| Setup | Author benchmark YAML + cases | None — read existing logs |
| Judge | Metric folding over trials | Fixed thresholds, deterministic |
| Best at | Pre-deploy benchmarks | Regression tracking over real work |

Both are useful; they don't compete. Benchmarks test what you *predicted*; retrospective evaluation watches what *actually happened*.

## Commands

| Command | Effect |
|---|---|
| `/eval` | Grade card for the current session |
| `/eval --id <sessionId>` | Grade a specific session |
| `/eval --report <bundle-or-archive.zip>` | Grade from an exported artifact (works after the session is gone from the store) |
| `/eval --json` | Machine-readable metrics + card, with `sessionFormatVersion` |
| `/eval --out <path.(json\|md\|jsonl)>` | Persist the grade to a file — JSON object, Markdown card, or one jsonl record; terminal output unchanged |
| `/eval --attach` | Also write a companion grade card next to the session's newest `dsh-transcripts` artifact |
| `/eval-diff <beforeId> <afterId>` | Regression comparison, noise-tolerant |
| `/eval-diff … --json` | Machine-readable trend report |
| `/eval-history [N]` | Grade the last N sessions in this workspace and show the trend |
| `/eval-history … --json` | Machine-readable history report |
| `/eval-history --since 7d` | Grade only sessions with activity inside the window (`24h`, `30d` also parse) |
| `/eval-history --out report.csv` | Write the history matrix as CSV — one row per session, grades + key metrics (see [Interop & export](#interop--export)) |
| `/eval-baseline set [--id <sessionId>]` | Save the current (or given) session's grade card as this workspace's baseline |
| `/eval-baseline compare [--id <sessionId>]` | Diff the current (or given) session against the latest baseline, with signed deltas |
| `/eval-baseline list [N]` | List the last N baseline records, newest first (default 5) |
| `/eval-baseline clear` | Delete the baseline store, reporting how many records it removed |

`--since` filters by each session's **latest activity**, not its creation time: a session opened long ago but active an hour ago stays in the window; a freshly created but silent one drops out. With `--since 7d` the trend compares the first and last of the in-window set, and an empty window prints a clear message instead of a crash. Without the flag, behavior is exactly as before (last N sessions).

Use `/eval-history --out report.md` to save the terminal card as Markdown, add `--json` to save the JSON payload, or use a `.csv` path to save the one-row-per-session matrix (columns detailed in [Interop & export](#interop--export)). Relative paths resolve against the current session workspace (the process working directory when unavailable). Parent directories must already exist; file errors are reported without creating directories. Existing output files are overwritten.

`/eval-history` finds the sessions for you via the same `sessionQuery` seam `/archive` uses (scoped to the current workspace's `cwd`), grades each, and diffs the first against the last. `/eval-diff` remains the tool when you already know the two ids that matter.

## Configuring grade bands

The thresholds are defaults, not laws. A `gradeBands` block under the plugin's config node (naturally per-profile) overrides any dimension — values are the A–D upper bounds, ascending:

```yaml
session-eval:
  gradeBands:
    reliability: [4, 8, 15, 30]     # tool error-rate percent
    reask: [0, 2, 4, 8]             # corrections per 10 user turns
    toolLoad: [0.1, 0.5, 8, 20]     # tool calls per turn: [lowC, lowB, highC, highD]
    evidenceOrder: [10, 30, 50, 70] # answered-before-evidence percent
```

Any subset may be overridden; unlisted dimensions keep the documented defaults. Unknown keys, wrong arity, non-numeric, negative, or non-ascending values fail fast at plugin load with a readable error — sessions are never graded against bands nobody chose.

Typical use: grade the ten sessions before and after a plugin or prompt change; a persistent `Reliability` regression is an early warning that the change hurt real work, not just benchmarks.

## Dimensions & thresholds

All grades derive from four deterministic metrics. `n/a` when the session lacks the relevant activity.

| Dimension | Metric | A | B | C | D | E |
|---|---|---|---|---|---|---|
| Reliability | tool error rate | ≤5% | ≤10% | ≤20% | ≤35% | >35% |
| Re-ask | corrections per 10 turns¹ | 0 | ≤1 | ≤2 | ≤4 | >4 |
| Tool load | tool calls per turn | 0.5–8 | 0.1–0.5 | <0.1 or 8–20 | >20 | — |
| Evidence order | answered-before-evidence rate² | ≤10% | ≤30% | ≤50% | ≤70% | >70% |

¹ A *correction signal* is each extra user message inside a consecutive-user run — the human re-asking before any assistant reply, a behavioral proxy for "the agent didn't get it right the first time."

² See [Why answer-only grading is not enough](#why-answer-only-grading-is-not-enough).

`Overall` is the **worst** graded dimension — conservative by design. Thresholds are constants in [`src/grade.ts`](src/grade.ts); making them configurable is on the roadmap (see issues).

Diff verdicts include a noise band (±2pp error rate, ±0.5 re-ask, ±1 tool load, ±10pp evidence order) so trivial jitter doesn't cry regression.

## Why answer-only grading is not enough

A session can produce the **right final answer along the wrong path**: the model answers first, then fetches evidence that happens to agree. Reliability, Re-ask, and Tool load are aggregates — they see *how much* tool traffic happened, never *when* it happened relative to the answer. Two sessions with identical turn counts, tool counts, error rates, and final answers can still differ in whether the answer was grounded.

Evidence order measures exactly that, deterministically:

- A *turn* is the event run between one user message and the next.
- A turn is *evidence-eligible* when it holds at least one assistant message and one **non-error** tool result — turns with no tools cannot be judged, and errored calls prove nothing.
- The *answer message* is the turn's assistant message with the longest visible text (ties break to the later message, since a final answer tends to come last). Interjections like "let me check" are short by comparison, so they don't mask the real answer.
- The turn counts against the session when the answer message precedes the turn's first non-error tool result — the agent committed to a conclusion before looking.
- Turns whose assistant content the adapter cannot read are excluded and noted, never guessed at.

The defaults are deliberately lenient (E only above 70%) because answering before evidence is sometimes legitimate — the human may ask for a guess-then-verify on purpose. Tighten `evidenceOrder` bands in config when your workflow forbids it.

This is the same class of check [agent-inspect](https://github.com/rajudandigam/agent-inspect) ships for TypeScript agents as instrumented trajectory contracts — including their [`broken-agent-debugging` starter](https://github.com/rajudandigam/agent-inspect/tree/main/examples/starters/broken-agent-debugging), whose same-answer/wrong-path fixture and typed step-order relation ([e65e944](https://github.com/rajudandigam/agent-inspect/commit/e65e94452fe784908565144b95c63366bfca96f6), [d9ab3e9](https://github.com/rajudandigam/agent-inspect/commit/d9ab3e981ba1cbac635924b8f9585469a20ece47)) this dimension mirrors. The difference: no instrumentation required — it is computed retroactively over session logs that already exist, so yesterday's sessions can be graded for path discipline today.

## Determinism guarantee

Same session logs in → same grade card out, every time, forever. There is no model in the loop, no sampling, no clock dependence in the metrics (wall time is reported, never graded). This is what makes `/eval-diff` trustworthy as a regression signal.

## Development

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm test            # vitest run
npm run bundle      # tsdown → lib/
```

## License

[MIT](LICENSE)

## Community

- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

> Using the toolchain? A ⭐ on the flagship [`dsh-session-export`](https://github.com/kittimzhe/dsh-session-export) helps other DSH users find it.
