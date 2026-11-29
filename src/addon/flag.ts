/**
 * The one switch for the whole listening add-on.
 * Default ON. Turn off in Settings, or open the app with `?addon=off`
 * (and `?addon=on` to turn it back on). When off, v3 behaves like v2:
 * no listeners are attached, no add-on UI renders, nothing is logged or synced.
 */
const KEY = "audiolab-v3-addon-enabled";

export function readAddonFlag(
  search: string = typeof location !== "undefined" ? location.search : "",
  storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage(),
): boolean {
  const param = new URLSearchParams(search).get("addon");
  if (param === "off" || param === "on") {
    try {
      storage?.setItem(KEY, param);
    } catch {
      /* storage full or blocked */
    }
    return param === "on";
  }
  try {
    return storage?.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function writeAddonFlag(enabled: boolean) {
  try {
    safeStorage()?.setItem(KEY, enabled ? "on" : "off");
  } catch {
    /* ignore */
  }
}

function safeStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export const ADDON_ENABLED = readAddonFlag();
