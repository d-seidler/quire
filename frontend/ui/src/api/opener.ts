// Opens an external URL in the system browser (Tauri) or a new tab (browser/mock).

import { t } from "./i18n";

const ERLAUBT = /^(https?|mailto):/i;

export async function openExternal(url: string): Promise<void> {
  if (!ERLAUBT.test(url)) throw new Error(t("linkNotAllowed", { url }));
  if ("__TAURI_INTERNALS__" in window) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else {
    window.open(url, "_blank", "noopener");
  }
}
