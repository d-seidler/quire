// History of a local project through the app (src-tauri/src/local.rs), same
// interface as the cloud server's HTTP history API.

import type { FileDiff, HistoryApi, Version } from "./types";

export async function createLocalHistoryApi(): Promise<HistoryApi> {
  const { invoke } = await import("@tauri-apps/api/core");
  return {
    list: (limit, before) => invoke<Version[]>("history_list", { limit, before: before ?? null }),
    version: (rev) => invoke<Version>("history_version", { rev }),
    diff: (from, to, path) => invoke<FileDiff[]>("history_diff", { from, to: to ?? null, path: path ?? null }),
    fileAt: async (rev, path) => {
      const bytes = await invoke<ArrayBuffer>("history_file", { rev, path });
      return bytes.byteLength > 0 ? bytes : null;
    },
    snapshot: (message) => invoke<Version | null>("history_snapshot", { message }),
    label: (rev, name) => invoke<void>("history_label", { rev, name }),
    unlabel: (rev, name) => invoke<void>("history_unlabel", { rev, name }),
    restore: (rev, path) => invoke<Version | null>("history_restore", { rev, path }),
    note: (author, text) => invoke<void>("history_note", { author, text }),
  };
}
