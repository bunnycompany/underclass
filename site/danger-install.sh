#!/bin/sh
# curl -fsSL https://danger.tech | sh
# Install the newest underclass alpha and enable reversible Bash/Zsh helpers.
# No sudo, runtime installation, repository builds, or model requests.
# Set UNDER_NO_SETUP=1 to skip automatic shell setup.
set -eu

main() {
  command -v node >/dev/null 2>&1 || {
    echo 'Node.js >=22.19 is required and was not found.
  macOS: brew install node        anywhere: https://nodejs.org' >&2
    return 1
  }
  command -v npm >/dev/null 2>&1 || { echo 'npm is required (it normally ships with Node.js).' >&2; return 1; }
  if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22 || (a===22 && b>=19) ? 0 : 1)'; then
    echo 'Node.js >=22.19 is required. Update Node and retry.
  macOS: brew upgrade node        or use nvm: nvm install 22' >&2
    return 1
  fi

  echo 'Installing the newest underclass alpha from npm...'
  # Defer npm's global postinstall setup until both version checks pass below.
  if ! UNDER_NO_SETUP=1 npm install -g --no-fund --no-audit underclass@alpha; then
    echo 'npm could not install globally — usually a permissions problem with your npm prefix.
  Do NOT reach for sudo. Point the prefix somewhere you own instead:
    npm config set prefix ~/.npm-global
    export PATH=~/.npm-global/bin:$PATH   # add to your shell rc too
  then re-run this installer.' >&2
    return 1
  fi
  prefix=$(npm prefix -g) || return 1
  under_bin="$prefix/bin/under"
  if [ ! -x "$under_bin" ]; then
    echo "Installed, but $under_bin is not executable. Check your npm prefix." >&2
    return 1
  fi
  if ! "$under_bin" --version || ! "$under_bin" danger --version; then
    echo 'Installed, but version verification failed. Check the installed package before running under setup --shell.' >&2
    return 1
  fi
  if [ "${UNDER_NO_SETUP:-0}" = 1 ]; then
    echo 'Shell setup skipped (UNDER_NO_SETUP=1). Enable it later with: under setup --shell'
  else
    echo 'Setting up Bash/Zsh helpers (offline)...'
    if "$under_bin" setup --shell; then
      case "${SHELL:-}" in
        bash|*/bash|zsh|*/zsh) echo 'Open a new terminal, then type `_` or `danger`.' ;;
        *) echo 'Shell helpers support Bash/Zsh. From either shell, run: under setup --shell' ;;
      esac
    else
      echo 'Installed, but shell setup did not finish. Retry: under setup --shell' >&2
    fi
  fi
  echo 'One-time model connection is still needed: run `under setup`.'
  echo 'Uninstall package: npm rm -g underclass'
}

# Keep execution after the complete script, so a truncated download cannot
# start a partially received installer.
main "$@"
