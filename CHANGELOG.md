## 0.7.1 — 2026-12-17

DSH 0.3.0-rc compatibility, and slash-menu commands that wait for their arguments.

- **Compatibility with the DSH 0.3.0-rc train.** Peer ranges for `@deepseek-ai/dsh-commands`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-session-query`, and `@deepseek-ai/dsh-tools` gain `>=0.3.0-rc.1` (the explicit prerelease bound, since semver tuple rules ignore `0.3.x` ranges for prereleases). `@deepseek-ai/cordis` `^4.0.2` already covers the 4.2.x runtime; the `sessionQuery` and `commands` surfaces this plugin uses are unchanged, and the persisted-log filename change (`session.v4.jsonl(.zstd)`) is absorbed by `sessionQuery`.
- **Fix: commands selected from the slash menu wait for arguments.** `/eval`, `/eval-diff`, `/eval-history`, and `/eval-baseline` registered without an `input` declaration, so slash-menu selection (Tab / Enter) executed them immediately with empty arguments instead of waiting for flags or subcommands. Each registration now carries an `input: { hint }`; a new `test/commandRegistration.test.ts` locks all four definitions.
- 155 tests, including the two new registration guards.

## 0.7.0 — 2026-12-03

Interop & export: grades that leave the terminal.

- New: `/eval --out <path.(json|md|jsonl)>` persists a single grading pass, format picked by the extension — `.json` is the exact `--json` object (`generator`/`sessionFormatVersion`/`metrics`/`card`), `.md` is the text card in a fenced Markdown block (same style as `/eval-history --out … .md`), and `.jsonl` is one line in the baseline-record schema. That jsonl line is the stable interop contract: field-for-field the record `/eval-baseline set` appends (`at`/`sessionId`/`generator`/`sessionFormatVersion`/`metrics`/`card`/`bandsFingerprint`/`source`), with `source: "out"` — a test round-trips an exported line back through `loadBaselineRecords`. Unsupported extensions are rejected at parse time (before any grading work); overwrite behavior and the `Could not write … to <path>` error style mirror `/eval-history --out` exactly (no parent-directory creation). `--out` combines with `--id`, `--report`, `--json`, and `--attach`; the terminal output is unchanged. `/eval-diff` deliberately gains no `--out` — scope control, noted in the README.
- New: `/eval --attach` gives the evidence package its own medical report. After grading (current session or `--id`), the command locates the newest dsh-session-export artifact for that session under its own `<cwd>/dsh-transcripts/` — `transcript-<id8>-YYYYMMDD-HHMMSS.(md|json|html)` or `bundle-<id8>-YYYYMMDD-HHMMSS.zip`, newest timestamp slug wins — and writes a companion `<artifact>.grade.json` beside it carrying `generator`/`sessionFormatVersion`/`sessionId`/`metrics`/`card`/`bandsFingerprint`/`at`. The filename contract (including the `session-`-prefix-stripping 8-char id token) is a local twin of the exporter's naming, deliberately not imported — zero cross-package dependencies. Writes are atomic (hidden temp file + rename; best-effort temp cleanup on failure), so a reader never sees a half-written card. A session that was never exported still grades fine; the output points at `/transcript` instead of erroring. `--attach` combines with `--id`/`--out`/`--json` (which gains an `attach` field); `--attach` + `--report` is a parse-time usage error, since an artifact grade has no session header to locate the workspace.
- New: `/eval-history --out <path.csv>` writes the history as a CSV matrix — one row per session, UTF-8, RFC-4180 quoting, header row always present (header-only for an empty workspace) so spreadsheets and `pandas.read_csv` consume it directly. Columns: `sessionId`, `at` (ISO-8601 UTC, empty when unknown), the five grade-letter columns `overall`/`reliability`/`reask`/`toolLoad`/`evidenceOrder`, and the metric values `toolErrorRate`/`correctionRate`/`toolLoadValue`/`answerBeforeEvidenceRate` in their raw units (fractions, per-10-turns, calls-per-turn); the value column is named `toolLoadValue` because the bare `toolLoad` name is already the grade column. A `.csv` path selects the matrix regardless of `--json` (which still governs the terminal).
- Docs: bilingual "Interop & export"（互操作与导出）README sections — the three `--out` formats, the jsonl record schema field by field, `--attach` semantics, the CSV column list, and a positioning table (deepeval / promptfoo / Inspect vs this plugin: what they evaluate, setup cost, judge, when to use — author-constructed pre-deploy cases vs looking back at real sessions at zero marginal cost). Command tables gained the three new rows.
- `BaselineRecord.source` widens to `'set' | 'out'` (type `BaselineSource`); `buildBaselineRecord` takes an optional `source`, and the store loader preserves the two known values when reading — so exported `out` lines keep their provenance after merging into a store. Default behavior is unchanged for every existing record.
- 33 new tests (`test/attach.test.ts` ×10: id token, slug matching across kinds/extensions, sidecar & foreign-file exclusion, tie-breaks, temp-then-rename order, rename-failure cleanup; `test/evalOut.test.ts` ×11: parse rules, all three formats' content, jsonl record shape + store round-trip, artifact `--report --out` combos, overwrite, unwritable-path error; `test/evalAttach.test.ts` ×7: found/not-found/newest-of-many, `--id` uses the graded session's own cwd, `--json` attach field, atomic write without temp leftovers, rename-failure surfacing; `test/historyCommand.test.ts` +5: CSV header/rows/escaping, empty-workspace header-only, overwrite, `.csv`-beats-`--json` for the file). 153 total green, `tsc --noEmit` clean, `lib/` rebuilt.

## 0.6.0 — 2026-11-30

Evidence order: the first path-sensitive dimension.

- New: `Evidence order` grades the **answered-before-evidence rate** — the share of turns whose answer message precedes the turn's first non-error tool result. A turn is the event run between user messages; it is evidence-eligible when it holds an assistant message and a non-error tool result; the answer message is the longest-visible-text assistant message (ties to the later one). Errored results prove nothing, toolless turns cannot be judged, and turns with unreadable assistant content are excluded and noted, never guessed at. Defaults A ≤10% / B ≤30% / C ≤50% / D ≤70% / E above — deliberately lenient because guess-then-verify is sometimes intentional; `gradeBands.evidenceOrder` (percent units, like reliability) tightens it per profile. `n/a` with a note when no turn pairs answers with evidence; the dimension's diff noise band is ±10pp (rates move in one-turn steps).
- The driver: three aggregate dimensions cannot see **when** tool traffic happened relative to the answer. Two sessions with identical turn counts, tool counts, error rates, and identical final answers can still differ in whether the answer was grounded — the same-order/wrong-path class the agent-inspect `broken-agent-debugging` starter demonstrates with instrumented trajectory contracts ([e65e944], [d9ab3e9]). This dimension computes the same discipline retroactively over persisted DSH session logs: no instrumentation, no new runs, yesterday's sessions gradeable today. README (en/zh) gains a "Why answer-only grading is not enough" section with the full derivation.
- Fix: `adaptEvents` now reads the **canonical session event envelope**. Production `sessionQuery.readSession` events carry the payload under `data` (`data.message` for assistant/tool-result messages, `data.name` for tool names) — the adapter previously read only the top-level `message`/`payload` key, so `isError` flags and tool names from real sessions were silently dropped (Reliability saw zero tool errors on every production session; the synthetic test fixtures happened to use the non-canonical shape the old reader matched). Both envelopes are now supported; the canonical one is covered by new tests.
- Compatibility: baseline records written by ≤0.5.0 deserialize without the new metrics fields; `/eval-baseline compare` and `/eval-diff` skip the Evidence order delta for those records instead of grading `undefined` (locked by a test that strips the field from a fresh record). New records carry `evidenceTurns`, `answerBeforeEvidence`, `answerBeforeEvidenceRate`, `evidenceUnreadableTurns` in the persisted metrics. Dimension columns in card/trend/diff renderers widened by one character to fit the new name.
- 120 tests green (13 new in `test/evidenceOrder.test.ts`: envelope projection, turn accounting, band boundaries, the README two-session story, diff verdicts, legacy-record skipping), `tsc --noEmit` clean, `lib/` rebuilt.

[e65e944]: https://github.com/rajudandigam/agent-inspect/commit/e65e94452fe784908565144b95c63366bfca96f6
[d9ab3e9]: https://github.com/rajudandigam/agent-inspect/commit/d9ab3e981ba1cbac635924b8f9585469a20ece47

## 0.5.0 — 2026-11-25

Baseline persistence + session-format guardrails.

- New: `/eval-baseline` command family. `set [--id <sessionId>]` grades the current session (or another, same default semantics as `/eval`) and appends a record to `<session cwd>/.dsh-evals/baseline.jsonl` — one JSON line carrying the timestamp, session id, generator version, session format version, full metrics, grade card, and a fingerprint of the active grade bands (sha256 over version + bands, 16 hex). `compare [--id <sessionId>]` grades the target session and diffs it against the workspace's latest baseline record reusing `/eval-diff`'s noise bands verbatim (`compareSessions`), printing per-dimension verdicts, driving dimensions, and signed deltas vs the baseline. `list [N]` shows the last N records newest-first (date, session id, Overall, version stamp; default 5). `clear` deletes the store, reporting how many records it removed (friendly no-op when none exist).
- New: session-format guardrails at three points. `/eval --json` and `--id` outputs carry a top-level `sessionFormatVersion` read from the session header (`SessionHeader.version`; null when unavailable, including every `--report` artifact grade, since the archived JSONL carries no header). A non-empty raw log that projects to 0 events adds a card note — "Projected 0 events from a non-empty log; session format may have drifted from what this version understands." — instead of silently grading zeros. And `/eval-baseline compare` prints an explicit warning before comparing across generator versions, bands fingerprints, or session format versions ("baseline recorded under …, current …; comparison crosses versions").
- The store is append-only and tolerant: bad lines are skipped and counted, never fatal — the same defensive posture as `adaptEvents` and the artifact loader. Zero runtime dependencies kept; the fingerprint uses node:crypto.
- `compareSessions` deltas now carry a numeric `change` field (after − before, in each dimension's own unit) so consumers can render signed differences without re-deriving per-dimension math; `/eval-diff`'s existing output is unchanged.
- Docs: bilingual README sections for the baseline store, the four subcommands, and the guardrails; commands tables updated.

## 0.4.3 — 2026-11-25

Version pinning + guard test; symmetric `--report`/`--id` mutex; docs boundary fixes.

- Fix: `VERSION` in `src/version.ts` had drifted to 0.3.0 while package.json said 0.4.2, so every shipped grade card printed v0.3.0. The literal is re-pinned to the release version, and a new guard test (`test/version.test.ts`) asserts it equals package.json's `version`, so CI catches the next drift. package-lock.json resynced and `lib/` rebuilt so the bundled artifact carries the right string too.
- Fix: `/eval --report b.zip --id x` parsed successfully and silently preferred `--report` — the mutex was only checked inside the `--report` branch. It now fires at parse time in either order, with the same usage-error message as before.
- Docs: the threshold table now matches the code — Re-ask B is `≤1` (not `<1`) and E is `>4` (not `≥4`); exactly 1.0 grades B and exactly 4.0 grades D, locked by new boundary tests. Sample outputs bumped to the shipped version; README.zh.md's command table gained the missing `--report` row.

## 0.4.2 — 2026-11-23

Peer-range compatibility release (no behavior change).

- `@deepseek-ai/dsh-*` peers widened to `^0.1.5-rc.3 || ^0.2.0 || >=0.2.2-rc.1`, covering the full 0.2.2 release-candidate train (rc.1–rc.5, the current `latest`) and every later 0.2.x stable. rc.2–rc.5 shipped search and chat-import features with no session-format changes, so the rc.1-validated runtime remains the baseline.

## 0.4.1 — 2026-11-05

Peer-range compatibility release (no behavior change).

- `@deepseek-ai/dsh-*` peers widened to `^0.1.5-rc.3 || ^0.2.0 || 0.2.2-rc.1` and `@deepseek-ai/cordis` to `^4.0.2`, ahead of the DSH 0.2.2 release train.
- Verified against `@deepseek-ai/*@0.2.2-rc.1` in a scratch install: full suite 60/60 green. Notably `SESSION_FORMAT_VERSION` moved 3 → 4 upstream; a v3-header archive still round-trips through the 0.2.2 `buildArchiveFromLog` (historical formats are translated), so existing exported bundles keep grading identically.

## 0.4.0 — 2026-11-05

Evidence-handoff closure (#8): `/eval --report <bundle-or-archive.zip>`.

- Grades straight from an exported dsh-session-export artifact — bundle ZIPs (nested archive.zip) and raw /archive ZIPs — no session id to copy, and it works after the session is gone from the store.
- The artifact's JSONL is the canonical event log, so `--report` matches `/eval --id` exactly; a round-trip test builds bundles with the real dsh-session-export writer and asserts identical metrics and cards.
- Zero runtime dependencies kept: a minimal ZIP reader (central directory + raw DEFLATE via node:zlib, CRC32-verified) mirrors the export writer; dsh-session-export is a devDependency only, for the interop test.
- README.md / README.zh.md document the recall → report → eval closure with a worked example.

## 0.3.0 — 2026-10-23

Feature release: configurable grade bands (#1) and the history time window (#2).

- New: a `gradeBands` config block overrides the default thresholds for any dimension, per-profile — `reliability` in error-rate percent, `reask` in corrections per 10 user turns, `toolLoad` as `[lowC, lowB, highC, highD]` calls per turn. Invalid config (unknown keys, wrong arity, non-numeric, negative, non-ascending) fails fast at plugin load with a readable error; defaults are unchanged when nothing is configured.
- New: `/eval-history --since 24h|7d|30d` grades only sessions whose latest activity falls inside the window — filtered by last event time, not creation time. An empty window prints a clear message; without the flag the behavior is exactly as before.

## 0.2.4 — 2026-10-11

Feature release: eval-history report files.

- New: `/eval-history --out PATH[.md|.json]` writes the history report to a Markdown or JSON file instead of only echoing it (contributed by @varshith84 in #4, merged as 117f918 after a maintainer rebase).

# Changelog


## 0.2.3 — 2026-10-03

Docs polish round (no runtime changes).

- Install detail completed: requirements, GitHub install route, the `cordis.patch.yml` row.
- Contributor block links the open-gap issues directly; sample outputs aligned with the shipped version.
- Community section; bilingual issue templates (`.github/ISSUE_TEMPLATE/`).
- English/Chinese README sections kept in sync.

## 0.2.2 — 2026-10-02

Contributor-first docs release.

- Install command fixed to `dsh plugin --profile web add dsh-session-eval` (a global npm install does not mount the slash commands).
- README.zh.md language switch fixed (English link restored, toggle on top); sample outputs bumped to the shipped version.
- Skeleton: one-liner → install → try-once → toolchain table → 6-line contributor block.
- CONTRIBUTING.md (with source map), SECURITY.md, CODE_OF_CONDUCT.md added; GitHub topics set.
- Docs no longer hardcode test counts.
- Install details (GitHub route + `cordis.patch.yml`), Development/Community footers, and issue links #1–#3 added for parity with the sibling plugins.
- GitHub issue templates (`bug_report`, `feature_request`) added.


## 0.2.1 — 2026-09-26

- **Fix: ship the bundle overlay.** v0.2.0 declared `dsh.bundle.patch: ./cordis.patch.yml`
  in `package.json` but the file was never committed, so the published tarball did not
  contain it and `dsh web` failed at startup with
  `failed to read overlay .../dsh-session-eval/cordis.patch.yml: ENOENT`.
  The overlay (mounting `/eval`, `/eval-diff`, `/eval-history`) is now in the tarball;
  verified with `npm pack --dry-run`.
- **Fix: peer ranges match the current harness.** `@deepseek-ai/*` peers and dev
  dependencies moved from `^0.1.1-rc.2` to `^0.1.5-rc.3` (semver prerelease ranges do not
  cross `0.1.1-rc.x` → `0.1.5-rc.3`, which let stale `0.1.1-rc.2` copies install into
  profiles and shadow the running harness). `@deepseek-ai/cordis` pinned to `4.0.2`,
  matching the official plugins at this harness level.
- Added this changelog; `files` always listed it but it was never written.

## 0.2.0 — 2026-09-25

- New `/eval-history [N] [--json]` command: lists the current workspace's recent sessions
  (same `sessionQuery` seam as `/archive`), grades the last N, and diffs first-vs-last for
  a trend verdict. Caps the manual id-picking that `/eval-diff` required.
- Version string single-sourced from `src/version.ts` (replaces four hardcoded `v0.1.0`
  strings).
- 8 new tests (35 total) and `typecheck` script.

## 0.1.0 — 2026-09-24

- Initial release: `/eval` grade cards from persisted session logs (tool-error rate,
  follow-up signals, tool load), `/eval-diff` regression comparison, no LLM judge.
