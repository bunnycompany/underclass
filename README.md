# underclass

`under` is a local-first coding agent for your terminal. Ask it to explore a
repository, make a change and run the tests. Work interactively, resume a
session, or delegate independent tasks to agents in isolated git worktrees.
Bring an OpenAI-compatible model endpoint: LM Studio, Ollama, or a remote API.

Requires Node.js 22.19 or newer.

## Install the published alpha

```sh
npm install --global underclass@alpha
# Open a new terminal, then:
_
```

This README describes **`0.0.1-alpha.2`**. To select this exact release:

```sh
npm install --global underclass@0.0.1-alpha.2
```

The published `0.1.0-alpha.1` release was intended to be `0.0.1-alpha.1` and
stays unchanged. `0.0.1-alpha.2` returns to the intended version series.
Use `@alpha` or the exact version: its SemVer order is lower than
`0.1.0-alpha.1` despite being newer. The `latest` tag remains on alpha.1;
bare `npm update` and older version notices may not offer this update.

For a local-only setup, start LM Studio or Ollama, then follow `under setup` or
run `under --lmstudio` / `under --ollama`. Once configured, try:

```sh
under "explain this repository and identify its test command"
under "fix the failing test and run it again"
under --continue
```

The agent can edit files and execute commands without per-edit approval. Use
version control and review the changes; cancellation does not undo earlier work.

Global npm registry/tarball installs on macOS and Linux automatically set up
**`under`**, **`_`**, and **`danger`** in Bash or Zsh without changing your login
shell. Open a new terminal after
installing. `_` uses your existing model configuration; it does not silently
choose a remote provider. If no model is configured, `under setup` helps you
connect one. No model requests or paid downloads happen during shell setup.

The footer's **danger mode** means the coding agent can use tools without
per-command approval, with your account's permissions and no sandbox. The
Danger shell helper is related but separate: it provides suggestions and
failure hints in ordinary Zsh, even when the agent is not running.

Zsh gets the full helper; Bash gets the commands, not Zsh's smart Tab/hints.
Existing aliases, commands, credentials and model maps are preserved. The npm
package exposes only `under` to avoid colliding with the unrelated DangerJS
executable; the shell setup makes the short names available when unclaimed.
If a name is already taken, use `under` or `under danger`.

Shell setup uses backed-up, clearly marked blocks. It skips project dependency
installs, CI and root/sudo installs. To opt out of global automatic setup:

```sh
UNDER_NO_SETUP=1 npm install --global underclass@alpha
```

If npm blocks install scripts (including newer npm allow-scripts policies),
automatic shell setup cannot run. Use `under setup --shell` once; no npm-wide
permission change is required. To repair that setup, or undo it:

```sh
under setup --shell
under setup --undo-shell
```

`under danger init` remains available for explicitly installing just the legacy
Zsh helper; undo that separate block with `under danger uninstall-shell`.

There is no hosted service or required subscription; you bring the model
endpoint.

## Privacy and local state

Prompts, attachments and code read by the agent go to the selected model
endpoint. Local servers keep that inference on your machine; a remote endpoint
receives that context. Check the provider/model printed at startup. The candidate
warns for non-loopback endpoints unless you disable the egress notice.

The agent tries local providers by default. Gateway discovery requires supplied
credentials and an eligible selection; explicit local provider flags skip that
gateway probe. The optional shell helper has its own completion configuration.
There is no analytics upload. Local run records and session histories live under
`~/.underclass/`; `UNDER_NO_TELEMETRY=1` disables run records, not session history.

To remove the package, run `under setup --undo-shell`, then
`npm uninstall -g underclass`. If you enabled the separate legacy helper, also
run `under danger uninstall-shell` before uninstalling the package.
Your configuration and session history remain yours to keep or delete.

## Interactive input and activity

The footer below the prompt shows waiting for the model, thinking (when the
provider streams reasoning), preparing tools, writing, running tools, retrying,
and compaction. A quiet task shows time since the last response/output rather
than implying progress. Live token counts marked `~` are estimates; reported
input/output usage replaces estimates as responses finish. Child agents and
reported spell.host uploads appear in the same panel. `/agents` and `/artifacts`
show details. Disable the panel with `UNDER_NO_ACTIVITY=1`.

Provider failures show compact reasons and retry/fallback transitions; a resumed
response names the model that is responding. `/errors` shows the last eight
provider errors retained by this process (bounded, with terminal controls removed
and common credential patterns masked). Original provider errors remain in the
local session log. A completed response is not a verified task outcome: a
prose-only turn is labeled `reply only · no tools run`, without a success tick.

Starting `under` without `--continue` starts a fresh conversation, not a shared
memory of every earlier agent. `/context` shows the current model, endpoint
origin, enabled tools, loaded history count, and instruction file sources without
making an inference request. It also works during a task. Name a project or
handoff when continuing another agent's work; Under does not automatically
import unrelated sessions or infer permission from a hostname.

If a shell-enabled model falsely says it cannot use the machine, Under can send
one factual capability correction. Follow-ups such as “can you actually do it
now” do not require a special action verb. This is recorded as a
harness message, not a new user request. It does not grant extra authority or turn
reboot/unlock/flash operations into diagnostics. A repeated blanket denial stops
with an explicit no-checks-run error. This narrow heuristic is not a general
task-success verifier; text-only runs, workflow phases, quoted/fictional examples,
explicit no-action instructions, and actual authorization blockers are not
retried by it. Resuming a history with unverified chat-only capability claims
adds a current-tool context note without deleting or rewriting the history.

Bracketed multiline paste stays in one editable `[paste …]` marker; Enter sends
it once. Use **Ctrl+V** or `/paste` for clipboard images or text; ordinary macOS
Cmd+V sends whatever text the terminal provides and cannot transfer image bytes.
Use `/attach <path>` for images, text, or PDFs, then Enter to send. A dropped file
path by itself also stages an attachment. Delete an image marker to remove it.

Images require a vision-capable model. If your server omits capability metadata,
use `--vision` only when you know the selected model supports images. Attachments
are limited to 12 MiB, text to 100,000 characters. PDF text extraction requires
`pdftotext` (on macOS: `brew install poppler`); scanned PDFs need OCR or page
images. Attachment contents go to your selected model endpoint when submitted.

Shell tools now default to 120 seconds unless the agent explicitly requests a
different timeout. Model silence stops a turn after 180 seconds (`--stall <sec>`;
`0` disables it, models marked slow default to 1800). `--timeout <sec>` bounds
the whole turn, including tools. Ctrl+C cancels the active turn, including retry
backoff. Repeated endpoint failures or five identical consecutive tool/results
stop with a visible explanation and leave session history available to resume.

If cancellation itself gets stuck, **press Ctrl+C again to exit**. An idle Ctrl+C
exits immediately; `/quit` also works during an active turn. Exiting keeps edits
already made—it is not a rollback. Interrupted paste framing no longer captures
Ctrl+C. Manual `_command` shell escapes also use process-group-aware cancellation.

`under --version` and the REPL's `/version` show the loaded build ID. The REPL
captures this at startup: rebuilding or updating files does **not** update an
already-running process. Fully exit and restart `_`/`under` to load a new build;
the startup line includes its ID so multiple alpha2 builds are distinguishable.

## Routing and Class web automation

Model-map tiers use static task heuristics; `--free` has bounded provider
fallback. Neither is JEPA-driven or an outcome-trained automatic router.
`under learn` reports observations from local run records; `--apply` stores those
observations without automatically changing model traits, avoidance or context
limits. A finished response is not evidence that the user's task succeeded.

Class is Underclass's bundled web-automation layer: think "curl++" for agents,
with browser interaction as one part of the broader automation/API/webhook
direction. Alpha.2 ships the optional browser-backed `class` tool; it does not
yet expose a dedicated HTTP-request or webhook action. HTTP APIs and outgoing
webhooks can still be called through shell tools such as curl.

The optional `class` tool can navigate live pages, extract text, click, fill forms,
and save screenshots. Playwright's browser executable is a separate download:

```sh
npm exec --yes --package=playwright@1.62.1 -- playwright install webkit
```

This matches the Playwright version used by this release. Installing the npm
package alone does not install the browser. `under doctor` does not yet verify
browser readiness. `UNDER_CLASS_ENGINE=chromium` selects Chromium when its
matching browser is installed instead. Browser state is separate from your
regular browser; cookies/localStorage are saved on explicit `class close`.
There is no dedicated web search or accessibility-tree action yet. Screenshots
need a subsequent image read and a vision-capable model. CAPTCHAs and passkeys
can require human interaction. Browser availability does not guarantee that a
model checks current facts or cites sources.

## Evidence and limits

Release checks cover terminal rendering, input, cancellation, provider recovery,
tool-context handling, workflow recovery and observation-only learning. Package
smoke checks exercise a clean install and offline CLI entry points. Exact build
and artifact checksums belong to the [release notes](https://permanent.sh/releases),
not a different earlier candidate. Graphical-terminal clipboard behavior and
general model reliability are not certified by those checks.

Night Person's verified run was a supervised daytime pilot: 2/2 steps in
16m12s, with the retained 18 tests and independent checks passing on an earlier
build. It was not full-night endurance. Its 79,470 output tokens exceeded a
60,000 soft budget, which gates new agents but does not hard-cap running ones.

The historical 37/40 result is from an internal fixture suite, not SWE-bench.
No competitive SWE-bench result is claimed for alpha.2. Bun/Deno startup probes
do not establish full-agent correctness; Node remains the supported runtime.
The candidate includes an opt-in `under danger triage --jepa` bridge, but no model
weights or Python scorer. It needs an explicitly started loopback sidecar and
retains the static diagnosis. It does not change normal agent routing, and no
JEPA task-completion or model-routing improvement has been demonstrated.

Docs, source, and the honesty ledger: https://github.com/bunnycompany/underclass
Site and installer: https://permanent.sh

Early alpha. License: AGPL-3.0-only.
