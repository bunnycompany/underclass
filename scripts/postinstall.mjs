// Keep this source file in the package: a checkout may not have dist yet.
// Local dependency/workspace installs must not import the CLI or edit shells.
import {fileURLToPath} from 'node:url';
// A dependency of another global package inherits npm_config_global too.
// Only the top-level POSIX global CLI location is eligible for shell setup.
const packageRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const topLevelGlobal = /\/lib\/node_modules\/underclass$/.test(packageRoot) &&
  !packageRoot.slice(0, -'/lib/node_modules/underclass'.length).includes('/node_modules/');
const env = process.env;
if (topLevelGlobal && env.npm_config_global === 'true' && env.UNDER_NO_SETUP !== '1' &&
    !env.CI && !env.CONTINUOUS_INTEGRATION && process.getuid?.() !== 0 && !env.SUDO_USER) {
  try {
    const {runShellSetup} = await import('../dist/install-setup.js');
    runShellSetup(true);
  } catch (error) {
    console.error(`underclass: shell setup could not finish. Run under setup --shell after installation.\n${error instanceof Error ? error.message : String(error)}`);
  }
}
