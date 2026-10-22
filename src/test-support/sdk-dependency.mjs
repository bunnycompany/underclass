import { findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';

// Resolve the SDK's own pi-ai whether npm nests or hoists it.
const manifest = findPackageJSON('@earendil-works/pi-ai', import.meta.resolve('@earendil-works/pi-coding-agent'));
export const sdkDependency = (path) => new URL('./dist/' + path, pathToFileURL(manifest));
