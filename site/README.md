# site/

Static public pages for `under`, using the existing HTML and stylesheet. No
bundler or build step is needed to preview the pages. This directory also holds
the installer, hosting configuration and deployment script; editing copy does
not publish it.

## Alpha.2 release boundary

`0.0.1-alpha.2` is a candidate, not published. npm `alpha` and `latest`
still resolve to `0.1.0-alpha.1`. The original published version stays
unchanged; alpha.2 sorts below it in SemVer, so its eventual install instructions
must use the `alpha` tag or exact version.

Full SDK upgrade validation is pending, and the final artifact is not yet
frozen. Do not present an earlier candidate hash or test total as the final
release. Publication, the final hash and version targets will be updated only
after the final artifact is verified.

The public repository at https://github.com/bunnycompany/underclass is a
separate single-package export: root `src/`, `package.json` and `README.md`.
Its `origin/main` commit `9348eeb` has no merge base with the local monorepo
at `f0c1bcc`. An ahead/behind count here is not ordinary merge divergence.
Do not merge or push monorepo history into that public repository. Prepare a
reviewed export separately, using `packages/under/README.md` as its root README.
Links to monorepo-only paths are not presumed to work on public GitHub.
No GitHub release object exists yet.

Current onboarding evidence is scoped to 14 onboarding unit tests, real macOS
Bash/Zsh checks, and a real Linux x86_64 container with Node 22.23.2 and npm
10.9.8 covering global install, shell setup, commands, and undo. Both installers
passed 34 mock tests. These are targeted checks, not a final release test total
or completion of the SDK upgrade validation. Earlier artifact audits are
historical evidence only.

## Candidate onboarding copy

Node.js 22.19 or newer is a prerequisite; the installer does not install a
runtime or use sudo. Alpha.2 adds automatic, offline shell setup to direct global npm
registry/tarball installs on macOS and Linux for non-root users outside CI.
The postinstall hook accepts only the POSIX package path ending in
`/lib/node_modules/underclass`; project dependency installs and indirect global
dependencies do not edit shell files. Automatic setup is not certified for npx,
local installs, source links, or Windows.
Bash gets command shortcuts; only Zsh gets the full helper with
smart Tab and failure hints. The package still exposes only the `under` binary.
After successful setup, open a new terminal and type `_` or `danger`. Existing
names are preserved; use `under` or `under danger` if a shortcut is already taken.
Do not promise working shortcuts when setup was skipped, failed, or reported
an unsupported shell.

A one-time model connection is still needed: run `under setup` to connect a
model and check tool use. Shell setup does not add an API key, select a remote
provider, or start paid inference. Existing model settings are preserved.

Setup uses managed rc blocks and backs up existing rc files without changing
the login shell. Set `UNDER_NO_SETUP=1` to opt out of automatic setup. Repair
with `under setup --shell`; undo the managed blocks with `under setup --undo-shell`
before `npm rm -g underclass`. The separate legacy `under danger init` block is
removed with `under danger uninstall-shell`.

Danger mode is separate from the shell helper: the coding agent runs with your
full account permissions, no sandbox, and no per-command approval. Enabling
the shell helper does not enable danger mode.

## Preview locally

```sh
python3 -m http.server 8000 --directory site
# Open http://localhost:8000
```

Use an HTTP preview for root-relative links such as `/releases` and
`/olympics`. Check all three pages at narrow and wide widths. Retain the
existing design and the evidence qualifications alongside each number.

## Release copy checks

1. Keep published alpha.1 install instructions separate from candidate automatic
   setup. Node >=22.19 and a one-time model connection remain prerequisites;
   shell setup is offline and reversible. Do not promise alpha.2 from npm yet.
2. Separate targeted onboarding checks, pending SDK validation and historical
   experiments. The historical 40/40 validity
   gate tests fixtures, not models. Historical 37/40 is our internal fixture
   suite, not SWE-bench. No competitive SWE-bench claim is established.
3. Night Person is a supervised daytime 16m12s, 2/2-step pilot on an earlier
   build, not full-night endurance. Its 79,470 output tokens exceeded a 60,000
   soft budget because running agents are not hard-capped.
4. Bun 96 ms / Node 260 ms / compiled Deno 131 ms describe offline `--help`
   startup medians: five repetitions after warmup, warm caches, one shared Mac.
   They do not validate full-agent correctness. Node remains supported.
5. The candidate source includes the opt-in DM-JEPA 1.7 triage bridge, without
   model weights or the Python scorer. It requires an explicitly started
   loopback sidecar, retains static diagnosis, and does not route normal agent
   requests. Its 24 handwritten cases (static 19/24, model 1/24,
   hypothetical hybrid 15/24) are not real terminal data. Older 1.5 retrieval
   work does not validate 1.7 or coding-task completion. The later 51-incident
   real-session pilot also added no hybrid evaluation wins: static 14/15 and
   JEPA 2–3/15 in the reserved group. It is a private next-action pilot, not an
   independent public benchmark; three ambiguous controls remain separate.
6. Real macOS Bash/Zsh and Linux x86_64 container onboarding checks do not certify
   Windows, all-platform clipboard, GUI/browser or installation behavior.
   Activity indicators report events, not proof
   of task success. The agent has no automatic rollback or per-edit approval.
7. Local run records are not uploaded as analytics, but session histories also
   remain on disk and remote model endpoints receive submitted context. Verify
   discovery/egress descriptions against source, not old gateway prose.
8. Check same-origin links, external destination availability, version strings,
   HTML structure and the inline script's syntax/CSP hash. Public source links
   must match the single-package export, not the monorepo layout.

Correction: the previous maintainer notes described an obsolete landing-page
fixture matrix and gateway behavior, treated marginal intervals as rankings,
and assumed cloning the public remote yielded this monorepo. Those instructions
are superseded by the evidence boundaries above.

## Installer checks and deployment boundary

`install.sh` defaults to published `0.1.0-alpha.1` and installs a site-hosted
tarball, not npm's `alpha` tag. It now verifies `under --version` and
`under danger --version`, without claiming a second binary or a DangerJS
collision. `UNDER_VERSION` plus `UNDER_TARBALL` permits explicit candidate
testing; the default must only change when the published artifact is available.
`danger-install.sh` continues to track `underclass@alpha`, which still resolves
to alpha.1. The staged installers suppress npm's setup hook during installation,
then call `under setup --shell` after version verification unless
`UNDER_NO_SETUP=1`. This does not make alpha.2 available or promise its shell
features in the published alpha.1 package. Model connection is separate; no
interactive endpoint setup starts without a terminal.

The 34 mock installer tests cover setup success, advisory setup failure,
opt-out, unsupported shells, prerequisites, version checks, paths with spaces,
global-prefix permissions and offline-doctor warnings. The terminal-ready
message appears only after successful setup in Bash/Zsh; skips and failures
provide recovery instructions.

The legacy `deploy.sh` refuses with the current installer override syntax. Its
old implementation then
copies the root changelog, removes staged tarballs, runs `npm pack` (including
the clean/build lifecycle), and deploys the assets. Running it would rebuild
the live checkout and replace the candidate with a new artifact.
Do not use it as a preview or copy-validation command. Packaging and deployment
require a separately coordinated release step after the exact public export and
artifact are settled.

Hosting configuration remains in `wrangler.jsonc`, `_headers` and
`_redirects`. The copy-button fix captures command text before adding its
button, handles clipboard rejection, and updates the exact CSP SHA-256.
No policy directive was loosened. See the
[Cloudflare static-asset header documentation](https://developers.cloudflare.com/workers/static-assets/headers/).

`node --test site/copy.test.mjs site/release-status.test.mjs` verifies copy-button
behavior, the exact allowed inline-script hash and release/onboarding copy
boundaries. Installer fixtures are checked separately with
`node --test site/install.test.mjs site/danger-install.test.mjs`.
An earlier local Chrome preview with the real CSP loaded the copy controls
without console errors. Index and release
pages were checked at desktop width and 390 px with no page overflow; ledger
labels no longer overlap their text. This is not an all-browser certification.
