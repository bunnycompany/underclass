#!/bin/sh
# under — one-command installer                       https://permanent.sh
#
# Read this before running it; it is short on purpose. What it does:
#
#   1. checks Node >= 22.19 and npm exist
#   2. installs `underclass` into your npm prefix without sudo
#      (CLI is prebuilt; dependencies may compile native components)
#   3. verifies `under --version` and `under danger --version`
#   4. enables reversible Bash/Zsh helpers with `under setup --shell` (offline)
#      Model connection is a separate, one-time step: `under setup`.
#
# Package uninstall is one command, printed at the end. Alpha software: the
# CHANGELOG lists known issues by name rather than pretending there are none.
#
#   curl -fsSL https://permanent.sh/install | sh
#
# Overridables:
#   UNDER_VERSION=<version>     expected version (default: published alpha below)
#   UNDER_TARBALL=<url-or-path>   install from somewhere else (used by CI/tests)
#   UNDER_NO_SETUP=1            skip automatic setup
# For an unpublished candidate, set BOTH to its version and local tarball.
#
# Everything lives in main() so a half-downloaded script does nothing at all.

set -eu

VERSION="${UNDER_VERSION:-0.1.0-alpha.1}"
TARBALL="${UNDER_TARBALL:-https://permanent.sh/underclass-${VERSION}.tgz}"

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
dim()  { printf '\033[2m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

verify_version() {
  VERIFY_NAME=$1
  shift
  if ! GOT=$("$UNDER" "$@" 2>/dev/null); then
    fail "$UNDER $* failed — the installed command could not be verified."
  fi
  case "$GOT" in
    "$VERIFY_NAME $VERSION"|"$VERIFY_NAME $VERSION (build "*) dim "$GOT" ;;
    *) fail "$UNDER $* reports '${GOT:-nothing}', expected $VERIFY_NAME $VERSION — check the installed package and PATH ordering." ;;
  esac
}

# True only when /dev/tty can genuinely be opened — file-test flags on the
# device node pass in CI/pipes where an actual open fails, and the difference
# broke the piped path in testing.
has_tty() { ( exec < /dev/tty ) 2>/dev/null; }

main() {
  say "under ${VERSION} — installer"
  dim "Early alpha. It works, it is honest about what does not:"
  dim "https://permanent.sh/CHANGELOG.md"
  echo

  # --- prerequisites, checked before anything is written ---------------------
  command -v node >/dev/null 2>&1 || fail "Node.js >= 22.19 is required and was not found.
  macOS:  brew install node        anywhere: https://nodejs.org"
  command -v npm >/dev/null 2>&1 || fail "npm was not found (it normally ships with Node)."

  NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
  NODE_MINOR=$(node -p 'process.versions.node.split(".")[1]')
  if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 19 ]; }; then
    fail "Node $(node -v) is too old — under's agent SDK needs >= 22.19.
  macOS:  brew upgrade node        or use nvm: nvm install 22"
  fi
  dim "node $(node -v), npm $(npm -v)"

  # Search tries system rg, then the optional bundled binary, then grep/find.
  if ! command -v rg >/dev/null 2>&1; then
    dim "No system ripgrep (rg) found. Search tries bundled ripgrep, then grep/find if unavailable."
  fi

  # --- install ---------------------------------------------------------------
  say "Installing underclass ${VERSION}"
  dim "The CLI is prebuilt; npm dependencies may compile native components."
  dim "npm install -g ${TARBALL}"
  # Defer npm's global postinstall setup until both version checks pass below.
  if ! UNDER_NO_SETUP=1 npm install -g --no-fund --no-audit "$TARBALL"; then
    echo
    fail "npm could not install globally — usually a permissions problem with your npm prefix.
  Do NOT reach for sudo. Point the prefix somewhere you own instead:
    npm config set prefix ~/.npm-global
    export PATH=~/.npm-global/bin:\$PATH   # add to your shell rc too
  then re-run this installer."
  fi

  # --- verify: the sole bin and its danger subcommand report this version ----
  # Located the way a shell would (PATH first), then by asking npm. The npm
  # fallback path is checked with -x before use because npm REDACTS its own
  # output: a prefix containing a token-looking segment comes back with `***`
  # in it, which is not a path you can execute. Found the hard way.
  say "Verifying"
  UNDER=""
  if command -v under >/dev/null 2>&1; then
    UNDER=$(command -v under)
  else
    for c in "$(npm prefix -g 2>/dev/null)/bin/under" "$(dirname "$(command -v npm)")/under"; do
      if [ -x "$c" ]; then UNDER="$c"; break; fi
    done
  fi

  if [ -z "$UNDER" ]; then
    NPMBIN="$(npm prefix -g 2>/dev/null)/bin"
    warn "npm reports the install succeeded, but this shell cannot find \`under\` —"
    warn "npm's global bin dir ($NPMBIN) is not on your PATH."
    warn "  export PATH=\"$NPMBIN:\$PATH\"    # add that line to your shell rc too"
    warn "Then verify yourself:  under --version   (should say $VERSION)"
    warn "                       under danger --version   (should say $VERSION)"
    echo
    warn "Installed, NOT yet verified. Everything below assumes the PATH fix."
    dim "Then run: under setup --shell   # offline Bash/Zsh helpers"
    dim "One-time model connection is still needed: run \`under setup\`."
    dim "Uninstall package:  npm rm -g underclass"
    exit 0
  fi

  verify_version under --version
  verify_version danger danger --version

  SHELL_READY=0
  if [ "${UNDER_NO_SETUP:-0}" = 1 ]; then
    dim "Shell setup skipped (UNDER_NO_SETUP=1). Enable it later with: under setup --shell"
  else
    say "Setting up Bash/Zsh helpers (offline)"
    if "$UNDER" setup --shell; then
      SHELL_READY=1
    else
      warn "Installed, but shell setup did not finish. Retry: under setup --shell"
    fi
  fi

  # Toolchain + repo checks that need no model endpoint. Advisory: a missing
  # endpoint is expected at this point, not a failed install.
  echo
  say "Environment check (under doctor --offline)"
  "$UNDER" doctor --offline || warn "doctor flagged the items above — none of them undo the install."

  # --- walkthrough -----------------------------------------------------------
  echo
  say "Installed."
  if [ "$SHELL_READY" = 1 ]; then
    case "${SHELL:-}" in
      bash|*/bash|zsh|*/zsh) dim 'Open a new terminal, then type `_` or `danger`.' ;;
      *) dim 'Shell helpers support Bash/Zsh. From either shell, run: under setup --shell' ;;
    esac
  fi
  dim "One-time model connection is still needed: run \`under setup\`."
  echo
  if [ "${UNDER_NO_SETUP:-0}" != 1 ] && has_tty; then
    printf 'Run `under setup` now? [Y/n] '
    read -r REPLY < /dev/tty || REPLY=""
    case "$REPLY" in n|N|no|NO) ;; *) "$UNDER" setup < /dev/tty || true ;; esac
  fi
  echo
  dim "Uninstall package:  npm rm -g underclass"
}

main "$@"
