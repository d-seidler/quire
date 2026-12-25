// Yes/no question: native dialog in Tauri, window.confirm in the browser.

export async function frage(nachricht: string, titel = "Quire"): Promise<boolean> {
  if ("__TAURI_INTERNALS__" in window) {
    const { ask } = await import("@tauri-apps/plugin-dialog");
    return ask(nachricht, { title: titel, kind: "warning" });
  }
  return window.confirm(nachricht);
}
