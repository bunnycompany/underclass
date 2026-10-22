import type { SettingsManager } from "@earendil-works/pi-coding-agent";

/** Under does not opt into background model requests for prompt-cache warming. */
export function withoutCacheWarming(settings: SettingsManager): SettingsManager {
  // This SDK accessor reads global settings directly, bypassing applyOverrides.
  // Override only the session's accessor; leave saved user settings untouched.
  settings.getCacheWarmingMode = () => "off";
  return settings;
}
