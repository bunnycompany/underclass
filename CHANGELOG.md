# Changelog

Entries state what was verified, not what was intended. Retractions are recorded,
not deleted — see "How this repo gets measurement wrong" in `CLAUDE.md` for why.

## 0.0.1-alpha.2 — 2026-10-21

The agent SDK is pinned to 1.3.0 and undici to 8.10.2. The upgrade fixes
upstream model-switch reasoning handling, resumed-tool state and malformed
tool arguments. Under preserves explicit tools and automatic compaction,
disables the SDK's background cache warming without changing saved settings,
and treats unfinished streams as errors rather than successful completion.
The SDK does not automatically enable MCP, codemode or session sharing here.
This is a compatibility/security update, not a measured task-speed improvement.

Beginner setup: global user installs now stage offline, reversible Bash/Zsh
shortcuts for `_` and `danger`, preserving existing names and model settings.
Zsh receives the shell helper; Bash receives only the commands. Project-local,
CI and root/sudo installs do not edit shell startup files. `UNDER_NO_SETUP=1`
opts out; `under setup --shell` repairs and `under setup --undo-shell` removes
the managed blocks. Node 22.19+ and a model connection are still prerequisites;
there is no unattended model signup or automatic remote inference.

The new release payload includes the terminal/input/recovery improvements below
and the October 19 observation-only learner with versioned run evidence. Learning
no longer turns cancellations, provider errors or cumulative token totals into
automatic model-avoidance, prompt-trait or context-capacity verdicts. Its regression
tests are included in the standalone release gate.

The optional browser tool is included, but matching Playwright browser binaries
require a separate download; doctor does not yet check browser readiness. There
is no dedicated search/accessibility-tree action or automatic freshness policy.
The package README now states those limits and the exact browser install command.

Publish under `alpha`, not `latest`, and install with `underclass@alpha` or the
exact `underclass@0.0.1-alpha.2`. The original `0.1.0-alpha.1` stays unchanged.
JEPA remains a shadow-only opt-in; there is no claim of improved model routing,
full-night autonomy, or competitive SWE-bench performance.

### Earlier candidate record — October 18–19 (superseded)

This candidate consolidates the post-alpha.1 improvements below. A frozen tarball
passed local install verification on October 3; npm publication remains a separate
release step. This candidate was previously called `0.1.0-alpha.2` and was renamed
on October 3 at the owner's request. The original release was intended to be
`0.0.1-alpha.1`; the published `0.1.0-alpha.1` stays unchanged. Use the `alpha`
tag or exact version for this new candidate, which is lower in SemVer order.

Registry check, October 19: both `alpha` and `latest` still point to
`0.1.0-alpha.1`. Neither installs alpha.2 yet. The public repository is a separate
single-package export, not this monorepo's history. Its alpha.2 update and GitHub
release object are still being prepared; no monorepo merge/push is implied.

### Historical candidate verification and later research

The current locally staged and installed build is `ceff24f353ce`, built October
18, SHA-256 `18f0a79220085ce64a0fc0055ad355be9eefe77b9be3c79377a0053a8b5a3ed3`.
Its standalone export passed 284 release tests again on October 19. Prior
clean-install and 24 wire-check records remain in the private release audit;
those checks were not repeated in this review. Its opt-in shadow triage CLI is
included, but model weights, Python inference and research deltas are not.
The later observation-only learner/run-evidence changes and this documentation
update are not packed into this archive. Publication needs a newly reviewed
export if those contents are to ship; existing hashes/test claims cannot be reused.

Historical October 3 artifact: build `58e57c28c334`, SHA-256
`ab6a21a6d72e8ee2a51d7521344583c1e53a9831ae25784b951283d91e06425f`.
Its unit gate and 15 clean-installed CLI checks across Node 22.19.0, 24.19.0 and
26.4.0 passed. The 40/40 fixture-validity gate checks the harness, not model solve
rate. These are not test results for the later candidate. Graphical-terminal
clipboard paths, GUI/browser interactions and cross-platform installs remain
uncertified by these checks.

October 15 research remains separate from release validation:

- Bun 1.4 child-launch fix in source: reserve Bun's runtime separator so a
  flag-shaped subagent prompt cannot become CLI help/version and falsely count
  as success when no model/tool options precede it. New runner checks pass 26/26
  on Node and Bun; the original runner fails 11 of those Bun cases. Fifty
  fixed-runner/frozen-CLI stub cases preserve literal prompts and options. This
  does not switch the default runtime or certify interactive Bun parity.
- Offline `--help` startup medians: Bun 96 ms, Node 260 ms, asset-inclusive
  compiled Deno 131 ms. Five measured repetitions after a warmup, warm caches,
  one shared macOS host. Full-agent correctness and task speed are not established;
  Node >=22.19 remains supported. See `bench/runtime-packaging/README.md`.
- DM-JEPA 1.7 terminal triage began as optional shadow-only source work after
  the October 3 freeze; its bridge is included in the current candidate. On
  24 handwritten development cases: static
  19/24, model 1/24, hypothetical hybrid 15/24. Repeated formats/orders are not
  independent tasks or real terminal data. No default promotion is justified.
  Prior 1.5 retrieval experiments do not benchmark 1.7 or task completion.
  See `bench/terminal-jepa/integration.json` and `docs/hunch-and-activity.md`.
- The subsequent real-context replay scored 51 private-session incidents plus
  three ambiguous controls. On its reserved 15-case cwd group, static next-action
  rules scored 14/15 and JEPA 2–3/15 across context formats; a hypothetical hybrid
  added no evaluation wins. This is a next-action pilot, not verified repairs or
  an independent public benchmark. All arms and caveats are retained in the
  aggregate research report; raw session data is not exported.
- Historical 37/40 fixture results are not SWE-bench results. There is no verified
  competitive SWE-bench claim for alpha.2.

### October 17: provider recovery and false tool-access denials

Candidate source, not yet installed or published:

- Provider failures now show short reasons, bounded retry/fallback transitions,
  and the model that resumes responding. `/errors` retains the last eight
  detailed errors in-process; raw provider JSON no longer floods the normal
  transcript or gets printed again by the terminal failure handler.
- Prose-only turns show `reply only · no tools run`, not a success tick. Tool-using
  responses say `response complete`; neither is a verification of task success.
- Actual tool context explains scoped read-only capability checks. An explicit
  action request followed by a false blanket machine-access denial can receive
  one harness correction, recorded separately from user messages. It preserves
  cancellation/stall guards, never changes models to overcome a refusal, and
  does not grant authority for device unlocks, reboots, flashing, or other changes.
  A repeated denial fails explicitly. This is a narrow heuristic, not a guarantee
  of compliant or effective behavior from arbitrary models.
- Local fake-provider tests exercise 403/502 rendering, recovery, actual SDK tool
  execution after a denial, persistent denial, cancellation, and negative controls.
  These are harness tests, not new NVIDIA model-performance results.

Follow-up from an installed-candidate session: the guard missed “can you actually
do it now” because it required an action verb from a small whitelist. That
whitelist is removed; explicit no-action instructions and quoted/fictional
requests remain excluded. Resumed histories containing unverified chat-only
capability claims now receive a provenance-marked current-tool context note,
without deleting old messages. A resumed-REPL regression covers the exact
follow-up phrasing, correction, tool execution, and preserved history.

### October 16: explicit session context and workflow phase instructions

Source changes prompted by a fresh local-model session and supervised Night
Person tests (not changes to an already-installed runtime):

- Launch instructions distinguish fresh from resumed history, state the actual
  enabled tools and workspace, and request bounded evidence recovery when
  continuing another agent's work. `/context` exposes those facts and instruction
  sources without making an inference request. Other sessions are not silently
  imported, and a hostname alone does not establish either malicious intent or
  authority for unrelated changes.
- Unmistakable leading raw model-routing headers now fail with a bounded,
  non-retryable compatibility error before leaking into the transcript. This is
  not a Muse chat-template adapter; incompatible endpoints still need a correct
  server/parser. Structured thinking, normal text, tools and cancellation retain
  their existing behavior.
- Automatic preplanning now requires an explicit planning tier and does not
  nest inside workflow children. A normal/thinking tier fallback is not an
  opt-in to another planner.
- Workflow workers receive a phase-specific contract, not the generic repair
  directive or imperative editing boost. Planning/review can return their
  required result without edits; implementation still requires real work and
  verification. Ordinary explicit repair profiles retain their existing contract.

These changes have deterministic and real-SDK wire regression coverage. Live
model results are separate from that coverage and do not establish a general
solve rate or full-night reliability.

A supervised October 16 comparison used the same disposable two-step Node.js
task and independent acceptance checks for three free OpenRouter NVIDIA models.
Both the initial and phase-corrected default-settings rounds completed 0/3.
With the phase-corrected build `772e93d2c22a` and a **private request override**
setting `reasoning.effort=none`, Super VL completed in 2m27s: two commits, 13
passing tests, independent acceptance passed, and 5,440 reported output tokens.
Lightning exhausted the 18k soft budget during planning (20,009 reported output
tokens); Ultra stalled without a usable response. No fallback models were used.
Two invalid request-hook experiments were operator-aborted and excluded. This
is one sample per model/condition on a small synthetic task, not a benchmark
ranking; the successful reasoning override is not yet a shipping option or
default. Aggregate evidence is retained locally in
`.underclass/nightperson-final-DLqzsn/comparison.json`.

### October 3: Night Person pilot and failure recovery

A supervised daytime pilot completed both planned steps in an isolated Daybreak
snapshot in 16m12s using `stealth/space-bunny-alpha`. The retained 18-test suite,
original five baseline tests, and independent field-number checks passed. A
connection error recovered without operator prompts or task edits. No merge or
push was performed. This was frozen build `5edf6ece0f12`, still identifying as
`0.1.0-alpha.2`; it is not a full-night endurance result or a benchmark score.
It spent 79,470 output tokens against a 60,000 soft budget: the budget prevents
starting more agents after exhaustion, but does not cap an agent already running.

Subsequent source fixes, covered by deterministic regression tests:

- Buffered JSON agents count advancing activity as progress, while duplicate or
  invalid heartbeats do not keep a stalled child alive. Timeout/stall outcomes
  remain failures even if a child's signal handler exits zero.
- Mutating workflow failures are not blindly replayed, including malformed
  answers and transport errors; potentially completed work is preserved for
  verification. Read-only retries and fallback remain available.
- Failed verification or landing produces a failed workflow with its partial
  results retained. Resume validates saved commit checkpoints, and lost answers
  after a verification repair can recover from committed, verified work.
- Provenance reports use allowlisted model metadata and redact credential
  fields, authentication in URLs, and credential flags in argv. Git filenames
  retain their original whitespace. The 26-test provenance suite now has no
  assertion-free placeholders; this does not claim to detect every secret in
  arbitrary free-form text.

`npm run test:recovery` gates the new recovery, watchdog and provenance checks;
release CI also runs the terminal-progress regressions. Prerelease packaging
defaults to the `alpha` tag, leaving `latest` unchanged.

### SWE-bench runner process-tree cleanup

Host-side agent launches now use an asynchronous process group, stream capture,
bounded post-exit draining, and TERM→KILL escalation on timeout. This prevents
shell/tool descendants surviving an instance budget and writing into a
workspace after patch extraction. Verified by runner self-tests (see release
candidate validation).

September 29 recovery follow-up: the session wrapper now forwards task-branch
navigation and all-branch usage statistics. Recovery explicitly restores the
original task because the SDK removes a selected user message from active
context when navigating to it. Real-SDK regressions cover task/evidence
preservation and counting tokens spent on abandoned branches. This fixes the
benchmark-gated recovery path; it is not a measured solve-rate improvement.

The requested Splash endpoint is now the configured local endpoint. The fixture runner's
`--help` exits without probing a model, and unknown/incomplete arguments fail
before starting a benchmark.

Splash prefill progress now appears as “Processing prompt” and counts as model
liveness only when the processed-token count advances. Repeated progress and
keepalives do not defeat the silence deadline; cancellation still works. A
real-SDK streaming regression and a live full-tool fixture repair on port 8102
passed. The fixture is not evidence of a SWE-bench solve-rate improvement.

Input totals now include cached reads and cache writes, with cache reuse shown
separately. The previous totals omitted those categories. Fixture harness 1.2.0
and SWE harness 1.25.0 identify this metric change; old token measurements must
not be compared directly with the new totals.

The no-progress guard also detects exact 2–8-call cycles repeated five times,
not only consecutive identical calls. Tool/result fingerprints are bounded;
changing results remain eligible progress. Real-SDK tests reproduce an
alternating-read loop and verify it stops after ten calls, while changing-result
reads complete normally. This bounds a known failure mode, not measured accuracy.

Invalid browser/search calls and failed searches now throw through the SDK's
tool-error path instead of returning success-shaped error text. Real-SDK tests
verify both the terminal event and the model-visible tool result are failures.
Ordinary empty search results remain successful searches.

SWE harness 1.26.0 excludes explicitly ungraded predictions from solve-rate
denominators and paired comparisons. Timeouts remain visible as agent failures;
they are not presented as official test verdicts. Fixture scoring is unchanged.

SWE harness 1.27.0 adds an opt-in `--under-recovery-mode prefix-continuation`
experiment for investigation-budget handoffs. It retains schemas and conversation
history, skips compaction and appends a bounded repair directive. Output-limit
recovery remains on the edit-only path; the default is unchanged. Real CLI wire
tests verify prefix/schema preservation and the recovery-call bound. This is a
strategy experiment, not a measured performance improvement.

SWE harness 1.28.0 adds opt-in `--under-reasoning-effort` for catalog-identified
Splash models. Explicit `none` sends `reasoning_effort: "none"`; `default` omits
the field. The installed server maps `none` to disabled template thinking.
Real CLI wire tests cover explicit/default settings, unrelated providers and
the benchmark gate. The payload hook preserves existing fields. Ordinary Under
defaults are unchanged; speed and task quality require live measurement.

SWE harness 1.29.0 makes post-edit verification environment-aware. Host/no-exec
runs request source/diff review and an explicit unverified-behavior limitation,
not pytest or dependency installation. Container runs retain focused test
execution. Real CLI tests exercise both paths after an actual fixture edit.

### Terminal and agent activity

The interactive REPL uses the streaming markdown renderer and reserves a footer
below readline for agent activity, token estimates/usage, shell count, child
agents, and published artifacts. `_ <command>` remains a shell escape in the
REPL. Non-TTY runs keep plain output. See the Hunch/activity notes for details.

The September 27 stability pass fixes duplicate streamed answers/tool results,
fragmented markdown, and unterminated tool lines. Read/search calls are grouped;
shell commands and fenced code use the SDK's existing syntax highlighter.
Footer redraws preserve readline's cursor and use a separate scrolling region.
Explicit waiting/thinking/preparing/writing/tool/retry/compaction phases and
quiet-time indicators replace an ambiguous "working" status.

Bracketed multiline paste waits for Enter. Explicit clipboard image paste and
path attachments use the SDK image API; PDF extraction is optional via
`pdftotext`. Slow clipboard reads cannot silently attach to a later prompt.
`under doctor --offline` now also skips model-map reachability probes, not only
the conventional endpoint checks.

Follow-up terminal fixes (September 28): Ctrl+C now has a second-press exit path
when cancellation cannot settle, including during interrupted bracketed paste.
`/quit` works while a turn is active; manual shell escapes use SDK cancellation.
Resize clears the old footer instead of scrolling it into transcript. Markdown
soft breaks reflow, and output width follows the actual destination stream.
`--version`, `/version`, and REPL startup identify the loaded runtime build.
Tests include a real PTY with an uncooperative task, malformed paste framing,
and subword streaming after an empty-response/model-fallback sequence.

### Bounded agent turns

A local failure trace recovered from its connection error in about eight
seconds, then spent almost 52 minutes waiting for shell results. A recursive
home-directory search omitted a timeout and filtered exclusions only after
traversal. Bash calls now default to 120 seconds unless explicitly overridden.
Model silence has its own watchdog; retries and identical consecutive tool loops
are bounded, cancellation covers retry backoff, and incomplete turns are not
reported as successful. See `docs/release/alpha2-stability-2026-09-27.md` for
validation and the remaining network/manual-testing limits.

### Additional improvements since alpha.1

`class` headless WebKit tool, safer `--tools` allowlisting, small-window
compaction fitting, repository-aware path recovery, Hunch command suggestions,
ACP stdio, provenance, and overnight/fan-out recovery and verification. These
features are still early-alpha and should be reviewed individually before
production use.

## Unreleased — 2026-09-02

### `class` tool: headless WebKit browser, pulled from a secondary Mac

Drive a real browser from the agent loop (`navigate` / `click` / `fill` /
`extract` / `screenshot` / `close`) so `under` can finish auth walls, gated-repo
approvals, and OAuth device flows instead of handing them off. One persistent
Playwright WebKit context per run; storage state at
`~/.underclass/class-storage.json` survives across runs. Optional `playwright`
dep — the tool is registered regardless; first use without it returns a clear
install command. Source copied from the working checkout on a secondary Mac
(`src/tools/class.ts`, uncommitted on `bench-suite-glimmer`). Verified:
`node packages/under/src/tools/class.test.mjs` (dispatch + validation + 8k-char
truncation + navigate→click→screenshot flow, no real browser); live
`npx playwright install webkit` plus a real `navigate`/`extract`/`screenshot`/`close`
against https://example.com (title "Example Domain", h1 match, 32 KB PNG).

### `detectSilentNoOp` no longer flags a greeting as "described the work"

`--continue` / a one-shot `_` reports ~5k input tokens (tool schemas + history)
and 0 tools when the model correctly says hello. The guard used `input < 500`
as "not a real task"; that skip never fires on a tool-enabled turn. It now
looks at the user's new message, not the usage total. Verified by
`node packages/under/src/wire.test.mjs` (the `_` greeting case plus the
existing A1/A5 arms).

### Overnight runs stop dying on the endpoint, and land their own branch

Motivated by two real overnight runs in a downstream repo, both of which
finished their work and neither of which ended as merged code. Verified by
`node packages/under/src/workflow.test.mjs` (76/76) and
`node packages/under/src/fanout.test.mjs` (26/26); not yet verified against a
live endpoint.

- **Read-only transient errors are retried, then moved to a fallback model.** `429`,
  `Connection error.`, `5xx`, `ECONNRESET`-class failures get backoff retries
  (default 2: 20s, 40s) and then each `--fallback-model` in turn; the record
  carries `retries` and `fallbackModel`. Our own timeout/stall kills are
  deliberately not retried. October 3 correction: mutating calls are not
  automatically replayed, since tools may already have caused side effects.
  The field case: step 8 of 8 committed, then hit the
  free tier's daily 429 on the reporting call and was logged as failed.
- **`overnight` judges a step by git and verify, not by the model's answer.**
  Commits and changed files per step are recorded; a lost answer with a landed,
  verified commit is accepted; a `high`-confidence answer with no commit is
  recorded `low`. Planner steps may carry their own `verify` and `files`.
- **`overnight` lands.** New Land phase: fast-forward (or no-ff) merge onto the
  base branch, PR, or none — chosen with `--args '{"task":..,"land":..}'`.
  Refuses, with a reason, on a moved base, a dirty root, or a conflict.
- **`fan-out --verify <cmd>`** runs per worktree after commit; failures are
  preserved and never merged. Every fan-out writes
  `.underclass/fanout/<id>.digest.jsonl` as it goes. Stale zero-commit
  worktrees from earlier runs are pruned at start (`--no-prune` to keep).

## Since 0.1.0-alpha.1 — 2026-08-24

### A Rust rewrite, reaching its own alpha

A second, from-scratch implementation of `under`/`danger` in Rust, on a
separate `rust-alpha` branch (not merged into `main` — the two packages
currently share a name and haven't been reconciled into one tree yet).
What's actually verified, not claimed:

- **Cross-compiles clean for `i686-unknown-linux-musl`,
  `armv7-unknown-linux-musleabihf`, and `aarch64-unknown-linux-musl`** —
  confirmed real, correctly-formatted ELF binaries on the build machine.
  `i686-unknown-linux-musl` is the target iSH (the iOS terminal app that
  emulates x86 Alpine Linux) needs; the cross-compile is verified, an actual
  run inside iSH on a device is not — that's next.
- A tiny, single-binary, no-runtime agent is the whole point of doing this in
  Rust rather than porting the TypeScript version — how far down that goes
  (a Raspberry Pi board runs a full Linux, so it should just work; a Pico
  microcontroller is a much bigger stretch and untested) is a real open
  question, not a shipped claim.
- Every finding from an earlier adversarial review fixed and independently
  re-verified: an approval-gate bypass, a path-sandbox escape, a fabricated
  `learn --apply` message, a false CHANGELOG claim, five UX regressions.
- Three real bugs found only by running it against a live model and watching
  it fail: a hardcoded per-request timeout silently overriding the client's
  own configured one; a context-window safety guard that was a faithful port
  of the TypeScript version — right down to the warning text — but had zero
  call sites anywhere in the binary, so an undersized-context run would
  silently truncate and still report success; and `fan-out`/`workflow`
  hardcoding a remote guest session for every child agent regardless of what
  model was actually configured. All fixed; the full account, including how
  each was caught, is in `packages/under-rs/CHANGELOG.md` on that branch.

### `under` (TypeScript)

- A long-lived HTTP/2 connection to a Cloudflare-fronted endpoint (OpenRouter,
  and likely others) could go stale in undici's connection pool and fail the
  next request with `ERR_HTTP2_INVALID_SESSION` — reachable but
  undiagnosable as anything but "the network is broken." pi's SDK has a real
  fix for exactly this (disabling HTTP/2) but doesn't export it publicly;
  fixed by configuring undici directly instead of waiting on an export that
  doesn't exist.
- `--free` had real cooldown-tracking for a rate-limited model — five-minute
  backoff, distinct from a dead one — but the code that would have recorded a
  429 had zero call sites, so it kept re-selecting the same rate-limited model
  every future run. Wired in, and given a genuine same-session fallback: on a
  429, it switches to another currently-healthy free model and retries the
  same turn once, rather than either failing outright or hammering the
  original model to find out when it recovers.
- `under login openrouter` saves a key once (a local prompt, not OAuth) so
  `--free` stops asking for `OPENROUTER_API_KEY` on every session.
- Two files `index.ts` already imported were never committed — invisible on
  the machine that wrote them, broken on any fresh clone. Committed.

## 0.1.0-alpha.1 — 2026-08-07

First alpha. Correction (2026-10-15): the published package declares one binary,
`under`; the shell-helper mode is `under danger`. Earlier copy called these two binaries:

- **`under`** — a local-first coding agent on the pi SDK. Tiered model routing
  (`tiny`/`normal`/`thinking`, plus a `planning` role), plan-then-execute,
  fan-out across git worktrees, scripted workflows with content-addressed
  resume, telemetry to `~/.underclass/runs.jsonl`, `doctor`/`setup`/`learn`/
  `stats` subcommands, and an OpenRouter free-tier mode (`--free`).
- **`danger`** — zsh with help when you need it: Tab-on-prose completion,
  install hints on command-not-found, one-line hints after failures, and
  `danger why` to explain the last failure. A plugin, not a shell; one line to
  install, one to remove.

Plus a 40-task cross-agent benchmark (`bench/`), a SWE-bench harness, and the
measurement harnesses that keep both honest.

### Fixed in the run-up to this alpha (all with regression tests that were
verified to fail against the unfixed tree)

- `danger why` explained the string "danger why" instead of the failed command —
  it had presumably never worked in an installed shell — and its re-run guard
  approved `npm test; ./deploy.sh` because zsh rewrites `;` lists into newlines
  that the blacklist could not see. Fixed together; fixing only the first arms
  the second.
- `under fan-out` from a fan-out child could recurse without bound (4 → 16 → 64
  agents). Depth is now a counter with a ceiling (`UNDER_FANOUT_MAX_DEPTH`).
- A branch named in Cyrillic/CJK/emoji slugged to `""`, collapsing its worktree
  onto the worktrees directory: sibling work was committed as a gitlink onto the
  user's branch and cleanup deleted preserved worktrees. Hash fallback + path
  containment assertion.
- A workflow agent whose commit failed (an ordinary pre-commit hook, a missing
  committer identity) had its work force-deleted and was recorded `ok`; resume
  then replayed the false success forever. Commit failure is now agent failure,
  the worktree is preserved and named in the report.
- Fan-out judged emptiness from the branch ref, so an agent that ran
  `git checkout -b` had its work destroyed and reported as "no changes". Judged
  from the worktree's HEAD now; misplaced work is preserved and named.
- `batch_edit` grouped edits by path *string*, so `a.txt` + `./a.txt` became two
  whole-file rewrites and the last write clobbered the first. Groups by
  `statSync` dev:ino (`realpathSync` does not case-fold on macOS).
- `line_anchored_edit`'s whitespace-tolerant fallback replaced the matched line
  verbatim, destroying the indentation it existed to tolerate (Python
  IndentationError, Makefile "missing separator", YAML re-parenting). The
  matched line's indentation is re-applied; the hash anchor form dedents.
- Every `--ollama` run was declared an 8192-token context window, which pi's
  clamp turns into `max_completion_tokens: 1` — one token out, no tool calls,
  recorded as success. Ollama's real window is read from `/api/ps`, and a
  window too small to generate is refused before the first request.
- `workflow --list` executed the script header (`new Function`) — arbitrary code
  execution from listing a repo's workflows. Replaced with a non-evaluating
  literal parser.
- The shipped default model was `minimax-m2.7-jangtq-crack` — a private
  codename, hardcoded, shipping in `dist/config.js` (an earlier pass had
  scrubbed the same codename from `--help` text and missed this occurrence:
  wrong-scope grep, reported clean, was not). It was also dead: no longer
  served by the gateway, so a newcomer's first bare `under "..."` both leaked
  the codename and 400'd with no guidance. Default is now `default_model`, the
  gateway's own stable router alias — generic, and resilient to catalogue
  churn by construction, since a concrete model id is exactly what rotates out
  and kills every bare run.
- Provider preference had been reverted to remote-first (`245d492`) for a real
  reason — a live local server with a too-small model would silently hijack a
  run and fail — but the README kept promising "local-first, your code stays
  yours" regardless. Reverted the revert, and answered the original concern
  with transparency instead of defaulting to remote: the chosen provider/model
  now always prints, and an *implicit* local pick additionally prints how to
  switch to the hosted fleet. A weak local model you can see and redirect beats
  silently shipping your code somewhere the docs said it would not go.
- `packages/under/package.json` declared a bin named `danger`, which collides
  with DangerJS's own `danger` bin and EEXIST-fails the whole `npm install`,
  live-reproduced against npm 11.17.0 — a code-review-using developer's first
  command would have failed with a misleading fix suggestion. `under` is now
  the only bin; `danger.ts`'s `main()` is exported and dispatched via
  `under danger ...`, and the shell integration's bare `danger` word is
  unaffected (it already execs `dist/danger.js` by file path, not through
  npm's bin registration). Also fixes `npx underclass "task"`, which npm only
  resolves to a package's single bin when there is exactly one.
- `danger shell` (and `danger init --login-shell`) silently exited 1 with zero
  output on a machine without zsh: `whichZsh()` fell back to a hardcoded
  `/bin/zsh` even when that path did not exist, so `spawnSync` ENOENTed with
  nothing printed — or, for the login-shell path, baked a nonexistent
  interpreter into the generated `chsh` target. Now refuses with a clear,
  actionable message naming what is missing, before generating anything.
- `api.danger.plus` was the zero-configuration default agent provider, backed
  by a shared guest key (`DEFAULT_GUEST_KEY`) baked into every install — so a
  bare `npm install -g underclass && under "task"` silently sent code to a
  public, unauthenticated gateway (root `CLAUDE.md` P5-1/P5-2) with nobody
  having asked for that. A real key (`DANGER_API_KEY`/`UNDERCLASS_API_KEY`/
  `--api-key`) is now required before the provider is even probed, let alone
  auto-selected or preferred; `under doctor`'s default sweep no longer dials
  it without one either. Still fully usable with an explicit
  `--provider danger`/`-m danger/...` and a real key — this closes the silent
  default, not the capability.

### Security: the dangerOS threat model

Explored a design direction — an LLM-interpreter shell where `danger` replaces
zsh outright — by adversarially enumerating how it fails before building it
(`docs/design/dangeros-threat-model.md`). The verdict on the paradigm itself is
not a green light: auto-executing whatever a model suggests is not safe under
any guardrail set audited, because the one load-bearing control this package
has — a human reading a diff or a suggested command before Enter — is exactly
what a "no shell, just prose" design removes. A narrower version is judged safe
under strict conditions (never PID 1, a model-free recovery shell, suggestions
reviewed not auto-run); the missing guardrails for that version are specified
in the doc.

The audit's more urgent finding was three vulnerabilities live in `danger` **as
already shipped**, not dangerOS-hypothetical:

- **C1.** A failed command's output — attacker-influenceable, since any program
  can print anything — was handed verbatim to a bash-and-edit-capable agent on
  the `[f]ix`/`--yolo` path. Now explicitly fenced as untrusted data with an
  instruction not to act on anything inside it shaped like a directive.
  Defence in depth, not a guarantee: the real backstops stay the clean-tree
  requirement on `[f]ix` and the explicit `--yolo` opt-in.
- **C2.** A repo-local `.underclass/model-map.json` could repoint the shell
  path's endpoint at an attacker's URL — `git clone && cd && press Tab` sent
  the shell context (cwd, branch, uncommitted filenames) and the real API key
  to it, zero-click, no execution required. Fixed by provenance, not a
  blocklist: the shell path (never the agent path, which is not zero-click and
  already discloses) now drops repo-supplied endpoints entirely, so the host a
  request goes to can only come from the user's own global config.
- **C3.** `danger edit` uploads a file's full contents to produce the rewrite,
  and for a remote endpoint that upload happens *before* the diff and the
  `y/N` — so declining the diff could not un-send a `.env`. A file that looks
  like it holds secrets, heading to a non-loopback endpoint, now requires a
  separate, earlier confirmation naming the destination host.

All three shipped with regression tests reproducing the vulnerability against
the unfixed tree, per this changelog's own standard.

### Known issues (tracked, honestly)

- 8 review findings remain open in `docs/review/FINDINGS.md` — 12 were
  re-verified real against this tree on 2026-08-07 by independent agents with
  executed repros (7 high, 5 medium; none critical), and the sharpest pair is
  now fixed: A5 (the shipped default left a ~151-token generation budget
  against an endpoint that reports no context window, and the run did nothing
  while exiting 0) and A1 (an endpoint omitting token usage disarmed the
  silent-no-op detector). Both are guarded at the wire level now — the first
  request is weighed and refused before it is sent. W2/W5 (structured-output extraction losing a JSON answer
  after an unbalanced brace, or returning `{}` as success) are fixed too.
  Notables still open: piped multi-line stdin runs only the first line (A2);
  `under learn` can install a fictional `servedContext` (T3).
- The `danger` bin name collides with danger-js on npm (1.3M weekly downloads).
  This package is not published to npm — the installer serves a prebuilt
  tarball from permanent.sh — and the name question stays open until it is.
  The installer warns before shadowing an existing `danger` command.
- `api.danger.plus` has no authentication (`SECURITY.md`, P5-1). This alpha is
  local-first: point `under` at your own endpoints.
- The archived benchmark numbers predate two invalidating bugs and carry no
  provenance; do not quote them. A re-run is the gate for any published claim.
- Local `HEAD` and `origin/main` have diverged — not a simple unpushed state:
  origin has a commit local lacks, local has well over a hundred origin lacks,
  and the `v0.1.0-alpha.1` tag points to different commits on each side. No
  GitHub ref currently corresponds to what `npm pack` would publish. Flagged,
  not fixed here — reconciling real divergence is a judgment call about which
  side is authoritative, not a documentation fix.

License: AGPL-3.0-only.
