// Files for an upload into the project: from the file picker or dropped, including folders.
import type { UploadFile } from "../api/types";

/** Files the system puts into folders on its own. */
const JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/;

/**
 * macOS hands over names with split umlauts ("u" + "¨"); the path somebody types into
 * `image("…")` has the composed letter and would not find the file.
 */
const clean = (path: string) => path.normalize("NFC");

export const hasFiles = (dt: DataTransfer | null) => !!dt && [...dt.types].includes("Files");

export const pickedFiles = (list: Iterable<File>): UploadFile[] => [...list].map((data) => ({ path: clean(data.name), data }));

/** `readEntries` returns a folder in portions; an empty one is the end. */
async function children(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = dir.createReader();
  const all: FileSystemEntry[] = [];
  for (;;) {
    const part = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
    if (!part.length) return all;
    all.push(...part);
  }
}

async function collect(entry: FileSystemEntry, prefix: string): Promise<UploadFile[]> {
  if (JUNK.test(entry.name)) return [];
  const path = prefix + entry.name;
  if (entry.isDirectory) {
    const out: UploadFile[] = [];
    for (const child of await children(entry as FileSystemDirectoryEntry)) out.push(...(await collect(child, `${path}/`)));
    return out;
  }
  const data = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
  return [{ path: clean(path), data }];
}

/** Dropped files and folders. Call it in the event itself: afterwards the browser empties `dt`. */
export async function droppedFiles(dt: DataTransfer): Promise<UploadFile[]> {
  const entries = [...dt.items].map((item) => (item.kind === "file" ? item.webkitGetAsEntry?.() : null) ?? null);
  const plain = [...dt.files];
  if (!entries.some(Boolean)) return pickedFiles(plain);
  const out: UploadFile[] = [];
  for (const entry of entries) if (entry) out.push(...(await collect(entry, "")));
  return out;
}
