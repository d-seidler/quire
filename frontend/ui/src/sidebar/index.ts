// CONTRACT (fixed): implemented in wave 1 (task "project").
// Sidebar: project tree ("Dateien") and project-wide search/replace ("Suche").
import "./sidebar.css";
import { bindLabel, relabelTree, translatedText } from "../workspace/relabel";
import { t } from "./i18n";
import type { Backend } from "../api/backend";
import type { FileEntry, ProjectInfo, ReviewCount, SearchHit, SearchQuery, UploadFile } from "../api/types";
import type { Bus } from "../bus";
import { iconLabel } from "../icons";
import { formatReviewCount, openItems } from "../review/summary";
import { frage } from "../api/dialog";
import {
  dateiArt,
  istAusgeblendet,
  join,
  nameFehler,
  parentOf as elternOrdner,
  SYMBOLE,
  verschoben,
} from "./dateien";
import { droppedFiles, hasFiles, pickedFiles } from "./upload";

/** What the sidebar needs from the rest of the app (provided by main.ts). */
export interface SidebarApp {
  /** Save all dirty editor tabs (called before replace-all). */
  saveAll(): Promise<void>;
  /** Reload these files in the editor (called after replace-all). */
  reloadFromDisk(paths: string[]): Promise<void>;
  /** A file or folder was renamed/moved: open tabs follow. */
  moved(from: string, to: string): void;
  /** A file or folder went to the trash: its tabs close. */
  removed(path: string): void;
  /** Whether the user may upload files (default: yes, where the backend can). */
  canUpload?(): boolean;
}

export interface SidebarHandle {
  setProject(info: ProjectInfo): void;
  /** Reloads the tree via backend.listFiles(). */
  refresh(): Promise<void>;
  /** Marks the main file in the tree. */
  setMain(path: string): void;
  /** Switches to the search panel and focuses the search field. */
  showSearch(): void;
  /** Marks files with open review items (pill) and collapsed folders containing them (dot). */
  setReviewCounts(counts: ReviewCount[]): void;
  /** The user's role changed: shows or hides the upload. */
  refreshRole(): void;
  relabel(): void;
  destroy(): void;
}

/** Files the editor can open. */
const TEXT_EXTENSIONS = new Set(["typ", "bib", "yml", "yaml", "txt", "md", "csv", "json", "toml", "xml"]);
const SEARCH_DELAY_MS = 250;
/** Must match the hit cap of the backend (`quire-project`). */
const MAX_HITS = 10_000;
/** Characters of context kept before a match in the line preview. */
const PREVIEW_CONTEXT = 30;

const extension = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};
const isTextFile =(path: string) => TEXT_EXTENSIONS.has(extension(path));
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

function toggle(label: string, title: () => string): HTMLButtonElement {
  const b = h("button", "sb-toggle", label);
  b.type = "button";
  bindLabel(b, () => { b.title = title(); });
  b.setAttribute("aria-pressed", "false");
  b.addEventListener("click", () =>
    b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true")),
  );
  return b;
}

const pressed = (b: HTMLButtonElement) => b.getAttribute("aria-pressed") === "true";

export function createSidebar(
  container: HTMLElement,
  backend: Backend,
  bus: Bus,
  app: SidebarApp,
  /** Puts the search into this element (its own rail panel) instead of a tab next to the files. */
  searchHost?: HTMLElement,
): SidebarHandle {
  let files: FileEntry[] = [];
  let main = "";
  const expanded = new Set<string>();

  // ---- layout -------------------------------------------------------------
  const tabFiles = h("button", "sb-tab", translatedText(() => t("files")));
  const tabSearch = h("button", "sb-tab", translatedText(() => t("search")));
  for (const t of [tabFiles, tabSearch]) {
    t.type = "button";
    t.setAttribute("role", "tab");
  }
  const tree = h("div", "sb-tree");
  tree.setAttribute("role", "tree");
  tree.tabIndex = 0;
  const btnNeueDatei = h("button", "sb-tool");
  iconLabel(btnNeueDatei, "file-new", { iconOnly: true }).append(translatedText(() => t("addFile")));
  bindLabel(btnNeueDatei, () => { btnNeueDatei.title = t("newFile"); });
  const btnNeuerOrdner = h("button", "sb-tool");
  iconLabel(btnNeuerOrdner, "folder-new", { iconOnly: true }).append(translatedText(() => t("addFolder")));
  bindLabel(btnNeuerOrdner, () => { btnNeuerOrdner.title = t("newFolder"); });
  const btnAusgeblendet = h("button", "sb-tool sb-tool-toggle");
  const ausgeblendetText = iconLabel(btnAusgeblendet, "eye", { iconOnly: true });
  const btnUpload = h("button", "sb-tool sb-upload");
  iconLabel(btnUpload, "upload", { iconOnly: true }).append(translatedText(() => t("upload")));
  bindLabel(btnUpload, () => { btnUpload.title = t("upload"); });
  const uploadInput = h("input", "sb-upload-input");
  uploadInput.type = "file";
  uploadInput.multiple = true;
  uploadInput.hidden = true;
  for (const b of [btnNeueDatei, btnNeuerOrdner, btnUpload, btnAusgeblendet]) b.type = "button";
  const filesPanel = h(
    "div",
    "sb-panel sb-files",
    h(
      "div",
      "sb-tree-tools qs-head",
      h("span", "qs-head-title", translatedText(() => t("files"))),
      btnNeueDatei,
      btnNeuerOrdner,
      btnUpload,
      uploadInput,
      btnAusgeblendet,
    ),
    tree,
  );

  const patternInput = h("input", "sb-input");
  bindLabel(patternInput, () => { patternInput.placeholder = t("searchPlaceholder"); });
  patternInput.spellcheck = false;
  const caseBtn = toggle("Aa", () => t("matchCase"));
  const wordBtn = toggle("ab", () => t("wholeWords"));
  const regexBtn = toggle(".*", () => t("regex"));
  const includeInput = h("input", "sb-input");
  bindLabel(includeInput, () => { includeInput.placeholder = t("include"); });
  includeInput.spellcheck = false;
  const replaceInput = h("input", "sb-input");
  bindLabel(replaceInput, () => { replaceInput.placeholder = t("replace"); });
  replaceInput.spellcheck = false;
  const replaceBtn = h("button", "sb-replace-btn", translatedText(() => t("replaceAll")));
  replaceBtn.type = "button";
  const confirmBox = h("div", "sb-confirm");
  confirmBox.hidden = true;
  const errorBox = h("div", "sb-error");
  errorBox.hidden = true;
  const summary = h("div", "sb-summary");
  const results = h("div", "sb-results");

  const searchPanel = h(
    "div",
    "sb-panel sb-search",
    h("div", "sb-search-row", patternInput, caseBtn, wordBtn, regexBtn),
    h("div", "sb-search-row", includeInput),
    h("div", "sb-search-row", replaceInput, replaceBtn),
    confirmBox,
    errorBox,
    summary,
    results,
  );

  const menu = h("div", "sb-menu");
  menu.hidden = true;

  const root = h("div", "sb", filesPanel, menu);
  /** The search in its own panel (null: tabs "Files" and "Search" in one panel). */
  const searchRoot = searchHost
    ? h("div", "sb", h("div", "qs-head", h("span", "qs-head-title", translatedText(() => t("search")))), searchPanel)
    : null;
  if (searchRoot) searchHost!.replaceChildren(searchRoot);
  else {
    root.prepend(h("div", "sb-tabs", tabFiles, tabSearch));
    filesPanel.after(searchPanel);
  }
  container.replaceChildren(root);

  const showTab = (which: "files" | "search") => {
    if (searchRoot) return;
    filesPanel.hidden = which !== "files";
    searchPanel.hidden = which !== "search";
    tabFiles.setAttribute("aria-selected", String(which === "files"));
    tabSearch.setAttribute("aria-selected", String(which === "search"));
  };
  showTab("files");
  tabFiles.addEventListener("click", () => showTab("files"));
  tabSearch.addEventListener("click", () => {
    showTab("search");
    patternInput.focus();
  });

  // ---- tree ---------------------------------------------------------------
  const ZEIGE_ALLE_KEY = "quire.baum.alle";
  let zeigeAlle = (() => {
    try {
      return localStorage.getItem(ZEIGE_ALLE_KEY) === "1";
    } catch {
      return false;
    }
  })();
  let hiddenCount = 0;
  ausgeblendetText.append(translatedText(() => zeigeAlle ? t("hide") : hiddenCount ? t("allCount", { count: hiddenCount }) : t("all")));
  bindLabel(btnAusgeblendet, () => {
    btnAusgeblendet.title = zeigeAlle ? t("hideTitle") : t("showTitle", { count: hiddenCount });
  });
  let selected: string | null = null;
  type Bearbeitung =
    | { art: "datei" | "ordner"; ordner: string; fehler?: () => string; wert?: string }
    | { art: "umbenennen"; pfad: string; fehler?: () => string; wert?: string };
  let bearbeitung: Bearbeitung | null = null;

  const allePfade = () => new Set(files.map((f) => f.path));
  const istOrdner = (path: string) => files.some((f) => f.path === path && f.isDir);
  /** Open review items per file (only files with at least one). */
  let reviewCounts = new Map<string, ReviewCount>();
  const ordnerMitReview = (dir: string) => {
    for (const path of reviewCounts.keys()) if (path.startsWith(`${dir}/`)) return true;
    return false;
  };

  const symbol = (art: keyof typeof SYMBOLE) => {
    const s = h("span", `sb-icon sb-icon-${art}`);
    s.innerHTML = SYMBOLE[art];
    return s;
  };

  /** Inline name input for creating or renaming. */
  const eingabe = (start: string, tiefe: number, art: keyof typeof SYMBOLE): HTMLElement => {
    const input = h("input", "sb-edit");
    input.value = bearbeitung?.wert ?? start;
    input.spellcheck = false;
    const zeile = h("div", "sb-row sb-editing", h("span", "sb-caret"), symbol(art), input);
    zeile.style.paddingLeft = `${6 + tiefe * 12}px`;
    if (bearbeitung?.fehler) {
      zeile.classList.add("sb-invalid");
      zeile.append(h("div", "sb-edit-error", translatedText(bearbeitung.fehler)));
    }
    let fertig = false;
    const ende = (bestaetigen: boolean) => {
      if (fertig) return;
      fertig = true;
      if (bestaetigen) void bestaetige(input.value);
      else {
        bearbeitung = null;
        renderTree();
        tree.focus();
      }
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") ende(true);
      else if (e.key === "Escape") ende(false);
    });
    input.addEventListener("blur", () => ende(input.value.trim() !== "" && input.value !== start));
    queueMicrotask(() => {
      input.focus();
      const punkt = input.value.lastIndexOf(".");
      input.setSelectionRange(0, bearbeitung?.art === "umbenennen" && punkt > 0 ? punkt : input.value.length);
    });
    return zeile;
  };

  const renderTree = () => {
    const alle = allePfade();
    const sichtbar = files.filter((f) => zeigeAlle || !istAusgeblendet(f.path, alle));
    const versteckt = files.length - sichtbar.length;
    hiddenCount = versteckt;
    btnAusgeblendet.setAttribute("aria-pressed", String(zeigeAlle));
    relabelTree(btnAusgeblendet);

    const children = new Map<string, FileEntry[]>();
    const known = new Set(sichtbar.map((f) => f.path));
    const liste = [...sichtbar];
    for (const f of sichtbar) {
      for (let dir = parentOf(f.path); dir && !known.has(dir); dir = parentOf(dir)) {
        known.add(dir);
        liste.push({ path: dir, isDir: true });
      }
    }
    for (const f of liste) {
      const parent = parentOf(f.path);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(f);
    }
    for (const l of children.values()) {
      l.sort((a, b) =>
        a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : baseName(a.path).localeCompare(baseName(b.path), "de"),
      );
    }

    const frag = document.createDocumentFragment();
    const neuIn = (dir: string, depth: number) => {
      if (bearbeitung && bearbeitung.art !== "umbenennen" && bearbeitung.ordner === dir) {
        frag.append(eingabe("", depth, bearbeitung.art === "ordner" ? "ordner" : "typ"));
      }
    };
    const level = (parent: string, depth: number) => {
      neuIn(parent, depth);
      for (const entry of children.get(parent) ?? []) {
        const art = dateiArt(entry);
        if (bearbeitung?.art === "umbenennen" && bearbeitung.pfad === entry.path) {
          frag.append(eingabe(baseName(entry.path), depth, art));
          if (entry.isDir && expanded.has(entry.path)) level(entry.path, depth + 1);
          continue;
        }
        const row = h("div", `sb-row ${entry.isDir ? "sb-dir" : "sb-file"}`);
        row.dataset.path = entry.path;
        row.title = entry.path;
        row.setAttribute("role", "treeitem");
        row.style.paddingLeft = `${6 + depth * 12}px`;
        if (entry.path === selected) row.classList.add("sb-selected");
        if (istAusgeblendet(entry.path, allePfade())) row.classList.add("sb-hidden-entry");
        if (entry.isDir) {
          const open = expanded.has(entry.path);
          row.setAttribute("aria-expanded", String(open));
          row.append(h("span", "sb-caret", open ? "▾" : "▸"), symbol(open ? "ordner-offen" : "ordner"), h("span", "sb-name", baseName(entry.path)));
          if (!open && ordnerMitReview(entry.path)) {
            const dot = h("span", "sb-review-dot");
            bindLabel(dot, () => { dot.title = t("openReview"); });
            row.append(dot);
          }
          frag.append(row);
          if (open) level(entry.path, depth + 1);
        } else {
          row.append(h("span", "sb-caret"), symbol(art), h("span", "sb-name", baseName(entry.path)));
          if (!isTextFile(entry.path)) row.classList.add("sb-binary");
          const count = reviewCounts.get(entry.path);
          if (count) {
            const pill = h("span", "sb-review-pill", String(openItems(count)));
            bindLabel(pill, () => { pill.title = formatReviewCount(count, ", "); });
            if (count.ai > 0) pill.classList.add("sb-review-ai");
            row.append(pill);
          }
          // Hauptdatei wählen geht nur über das Kontextmenü: ein Knopf in jeder
          // Zeile wurde zu leicht aus Versehen getroffen.
          if (entry.path === main) {
            row.classList.add("sb-main");
            row.append(h("span", "sb-badge", translatedText(() => t("main"))));
          }
          frag.append(row);
        }
      }
    };
    level("", 0);
    if (!frag.hasChildNodes()) frag.append(h("div", "sb-empty", translatedText(() => t("empty"))));
    tree.replaceChildren(frag);
  };

  // ---- file operations ------------------------------------------------------
  const melde = (err: unknown) => bus.emit("status", { text: errorText(err), kind: "error" });

  async function aktualisieren() {
    files = await backend.listFiles();
    renderTree();
  }

  function starteNeu(art: "datei" | "ordner", ordner: string) {
    hideMenu();
    if (ordner) for (let d = ordner; d; d = parentOf(d)) expanded.add(d);
    bearbeitung = { art, ordner };
    renderTree();
  }

  function starteUmbenennen(pfad: string) {
    hideMenu();
    bearbeitung = { art: "umbenennen", pfad };
    renderTree();
  }

  async function bestaetige(wert: string) {
    const b = bearbeitung;
    if (!b) return;
    const name = wert.trim();
    const ordner = b.art === "umbenennen" ? elternOrdner(b.pfad) : b.ordner;
    const ziel = join(ordner, name);
    if (b.art === "umbenennen" && ziel === b.pfad) {
      bearbeitung = null;
      renderTree();
      return;
    }
    const vorhanden = allePfade();
    // Nur die Schreibweise ändern ist erlaubt (bild.PNG -> bild.png).
    if (b.art === "umbenennen" && ziel.toLowerCase() === b.pfad.toLowerCase()) vorhanden.delete(ziel);
    const fehler = () => nameFehler(name, vorhanden, ziel) ?? "";
    if (fehler()) {
      bearbeitung = { ...b, fehler, wert };
      renderTree();
      return;
    }
    bearbeitung = null;
    try {
      if (b.art === "datei") {
        await backend.createFile(ziel);
        selected = ziel;
        await aktualisieren();
        if (isTextFile(ziel)) bus.emit("open-file", { path: ziel });
      } else if (b.art === "ordner") {
        await backend.createDir(ziel);
        selected = ziel;
        expanded.add(ziel);
        await aktualisieren();
      } else if (b.art === "umbenennen") {
        await app.saveAll();
        await backend.renamePath(b.pfad, ziel);
        app.moved(b.pfad, ziel);
        for (const d of [...expanded]) {
          const neu = verschoben(d, b.pfad, ziel);
          if (neu !== null) (expanded.delete(d), expanded.add(neu));
        }
        selected = ziel;
        const neueHaupt = verschoben(main, b.pfad, ziel);
        await aktualisieren();
        if (neueHaupt !== null) bus.emit("set-main", { path: neueHaupt });
        bus.emit("status", { text: t("renamed", { from: baseName(b.pfad), to: name }) });
      }
    } catch (err) {
      melde(err);
      renderTree();
    }
    tree.focus();
  }

  async function papierkorb(pfad: string) {
    hideMenu();
    if (verschoben(main, pfad, "") !== null) {
      bus.emit("status", {
        text: t("mainProtected"),
        kind: "error",
      });
      return;
    }
    const ordner = istOrdner(pfad);
    const ok = await frage(
      t(ordner ? "trashFolder" : "trashFile", { path: pfad }),
      t("trash"),
    );
    if (!ok) return;
    try {
      await backend.trashPath(pfad);
      app.removed(pfad);
      if (selected && verschoben(selected, pfad, "") !== null) selected = null;
      await aktualisieren();
      bus.emit("status", { text: t("trashed", { name: baseName(pfad) }) });
    } catch (err) {
      melde(err);
    }
  }

  // ---- upload ---------------------------------------------------------------
  const canUpload = () => !!backend.uploadFiles && (app.canUpload?.() ?? true);
  let uploadDir = "";

  function pickUpload(dir: string) {
    uploadDir = dir;
    uploadInput.value = ""; // the same file again is a change, too
    uploadInput.click();
  }

  /** The server names the limit that was hit: "file larger than 104857600 bytes". */
  function uploadError(err: unknown): string {
    if ((err as { code?: string } | null)?.code !== "too_large") return errorText(err);
    const [, what, bytes] = /^(file|upload|project) larger than (\d+) bytes/.exec(errorText(err)) ?? [];
    return what ? t(`uploadTooLarge_${what}`, { max: Math.round(Number(bytes) / 1024 / 1024) }) : t("uploadTooLarge");
  }

  async function upload(dir: string, incoming: Promise<UploadFile[]> | UploadFile[]) {
    try {
      let list = await incoming;
      if (!list.length || !canUpload()) return;
      for (const { path } of list) {
        const target = join(dir, path);
        const parts = path.split("/");
        const error = parts.map((part) => nameFehler(part, new Set(), "")).find(Boolean)
          ?? (istOrdner(target) ? t("duplicateName", { name: path }) : null);
        if (error) throw new Error(t("uploadName", { path, error }));
      }
      const present = allePfade();
      const existing = list.filter((f) => present.has(join(dir, f.path)));
      if (existing.length) {
        const names = existing.slice(0, 3).map((f) => t("uploadQuoted", { name: f.path })).join(", ") + (existing.length > 3 ? " …" : "");
        if (!(await frage(t("uploadExists", { count: existing.length, names }), t("uploadReplace")))) {
          list = list.filter((f) => !existing.includes(f));
        }
      }
      if (!list.length) return;
      const count = t("fileCount", { count: list.length });
      bus.emit("status", { text: t("uploading", { files: count }) });
      await backend.uploadFiles!(dir, list);
      selected = join(dir, list[0].path);
      for (let d = parentOf(selected); d; d = parentOf(d)) expanded.add(d);
      await aktualisieren();
      bus.emit("status", { text: t("uploaded", { files: count }) });
    } catch (err) {
      melde(new Error(t("uploadError", { error: uploadError(err) })));
    }
  }

  btnUpload.addEventListener("click", () => pickUpload(zielOrdner()));
  uploadInput.addEventListener("change", () => void upload(uploadDir, pickedFiles(uploadInput.files ?? [])));

  /** Folder under the pointer (a file stands for its folder), "" = project. */
  const dropDir = (e: DragEvent) => {
    const path = (e.target as Element).closest?.<HTMLElement>(".sb-row[data-path]")?.dataset.path;
    return !path ? "" : istOrdner(path) ? path : parentOf(path);
  };
  const markDrop = (dir: string | null) => {
    filesPanel.classList.toggle("sb-drop", dir === "");
    for (const row of tree.querySelectorAll<HTMLElement>(".sb-row[data-path]")) {
      row.classList.toggle("sb-drop", !!dir && (row.dataset.path === dir || row.dataset.path!.startsWith(`${dir}/`)));
    }
  };
  const refreshRole = () => {
    btnUpload.hidden = !canUpload();
    if (btnUpload.hidden) markDrop(null);
  };
  refreshRole();
  filesPanel.addEventListener("dragover", (e) => {
    if (!hasFiles(e.dataTransfer) || !canUpload()) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "copy";
    markDrop(dropDir(e));
  });
  filesPanel.addEventListener("dragleave", (e) => {
    if (!filesPanel.contains(e.relatedTarget as Node | null)) markDrop(null);
  });
  filesPanel.addEventListener("drop", (e) => {
    if (!hasFiles(e.dataTransfer) || !canUpload()) return;
    e.preventDefault();
    const dir = dropDir(e);
    markDrop(null);
    void upload(dir, droppedFiles(e.dataTransfer!));
  });
  /** A file dropped beside the tree must not replace the app; the text editor handles its own drops. */
  const onStrayDrop = (e: DragEvent) => {
    if (e.defaultPrevented || !hasFiles(e.dataTransfer) || (e.target as Element).closest?.(".cm-content")) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "none";
  };
  document.addEventListener("dragover", onStrayDrop);
  document.addEventListener("drop", onStrayDrop);

  const openEntry = (path: string) => {
    if (isTextFile(path)) bus.emit("open-file", { path });
    else bus.emit("preview-file", { path });
  };

  const hideMenu = () => {
    menu.hidden = true;
    menu.replaceChildren();
  };

  type Eintrag = { label: string; tun: () => void; aus?: boolean; gefahr?: boolean } | "-";
  const zeigeMenu = (x: number, y: number, eintraege: Eintrag[]) => {
    menu.replaceChildren(
      ...eintraege.map((e) => {
        if (e === "-") return h("div", "sb-menu-sep");
        const item = h("button", `sb-menu-item${e.gefahr ? " sb-danger" : ""}`, translatedText(() => t(e.label)));
        item.type = "button";
        item.disabled = !!e.aus;
        item.addEventListener("click", () => {
          hideMenu();
          e.tun();
        });
        return item;
      }),
    );
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.hidden = false;
  };

  tree.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".sb-editing")) return;
    const row = target.closest<HTMLElement>(".sb-row");
    if (!row) return;
    const path = row.dataset.path!;
    selected = path;
    if (row.classList.contains("sb-dir")) {
      if (expanded.has(path)) expanded.delete(path);
      else expanded.add(path);
      renderTree();
    } else {
      renderTree();
      openEntry(path);
    }
  });

  tree.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const row = (e.target as HTMLElement).closest<HTMLElement>(".sb-row[data-path]");
    const path = row?.dataset.path;
    if (!path) {
      zeigeMenu(e.clientX, e.clientY, [
        { label: "newFile", tun: () => starteNeu("datei", "") },
        { label: "newFolder", tun: () => starteNeu("ordner", "") },
        ...(canUpload() ? [{ label: "upload", tun: () => pickUpload("") }] : []),
        "-",
        { label: zeigeAlle ? "hideHidden" : "showHidden", tun: umschalten },
      ]);
      return;
    }
    selected = path;
    renderTree();
    if (istOrdner(path)) {
      zeigeMenu(e.clientX, e.clientY, [
        { label: "newFileHere", tun: () => starteNeu("datei", path) },
        { label: "newFolderHere", tun: () => starteNeu("ordner", path) },
        ...(canUpload() ? [{ label: "uploadHere", tun: () => pickUpload(path) }] : []),
        "-",
        { label: "rename", tun: () => starteUmbenennen(path) },
        { label: "trash", tun: () => void papierkorb(path), gefahr: true },
      ]);
    } else {
      zeigeMenu(e.clientX, e.clientY, [
        { label: "open", tun: () => openEntry(path), aus: !isTextFile(path) },
        ...(extension(path) === "typ"
          ? [{ label: "setMain", tun: () => bus.emit("set-main", { path }), aus: path === main }]
          : []),
        { label: "newFileBeside", tun: () => starteNeu("datei", parentOf(path)) },
        "-",
        { label: "rename", tun: () => starteUmbenennen(path) },
        { label: "trash", tun: () => void papierkorb(path), gefahr: true },
      ]);
    }
  });

  /** Folder for "new": the selected folder, or the folder of the selected file. */
  const zielOrdner = () => (selected ? (istOrdner(selected) ? selected : parentOf(selected)) : "");

  function umschalten() {
    zeigeAlle = !zeigeAlle;
    try {
      localStorage.setItem(ZEIGE_ALLE_KEY, zeigeAlle ? "1" : "0");
    } catch {
      /* nur nicht gemerkt */
    }
    renderTree();
  }

  btnNeueDatei.addEventListener("click", () => starteNeu("datei", zielOrdner()));
  btnNeuerOrdner.addEventListener("click", () => starteNeu("ordner", zielOrdner()));
  btnAusgeblendet.addEventListener("click", umschalten);

  tree.addEventListener("keydown", (e) => {
    if (!selected || bearbeitung) return;
    const loeschen = e.key === "Delete" || (e.key === "Backspace" && (e.metaKey || e.ctrlKey));
    if (e.key === "F2") {
      e.preventDefault();
      starteUmbenennen(selected);
    } else if (loeschen) {
      e.preventDefault();
      void papierkorb(selected);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (istOrdner(selected)) {
        if (expanded.has(selected)) expanded.delete(selected);
        else expanded.add(selected);
        renderTree();
      } else openEntry(selected);
    }
  });

  const onDocPointer = (e: Event) => {
    if (!menu.hidden && !menu.contains(e.target as Node)) hideMenu();
  };
  const onDocKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") hideMenu();
  };
  document.addEventListener("pointerdown", onDocPointer);
  document.addEventListener("keydown", onDocKey);

  // ---- search -------------------------------------------------------------
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let lastHits: SearchHit[] = [];
  const collapsedGroups = new Set<string>();
  const hitOf = new WeakMap<HTMLElement, SearchHit>();

  const currentQuery = (): SearchQuery => ({
    pattern: patternInput.value,
    regex: pressed(regexBtn),
    caseSensitive: pressed(caseBtn),
    wholeWord: pressed(wordBtn),
    include: includeInput.value.trim() || null,
  });

  const showError = (text: string | null) => {
    errorBox.textContent = text ?? "";
    errorBox.hidden = text === null;
  };

  /** Line preview with the match highlighted, built from text nodes (no HTML parsing). */
  const preview = (hit: SearchHit): HTMLElement => {
    const line = hit.lineText;
    const start = Math.min(hit.range.start.character, line.length);
    const end = hit.range.end.line === hit.range.start.line ? Math.min(hit.range.end.character, line.length) : line.length;
    let before = line.slice(0, start);
    if (before.length > PREVIEW_CONTEXT) before = `…${before.slice(-PREVIEW_CONTEXT)}`;
    else before = before.trimStart();
    return h("span", "sb-preview", before, h("mark", "sb-match", line.slice(start, end)), line.slice(end));
  };

  let readSummary = () => "";
  summary.append(translatedText(() => readSummary()));

  function searchSummary(hits: number, files: number) {
    return () => t("hitsInFiles", {
      hits: t("hits", { count: hits }),
      files: t("fileCount", { count: files }),
      more: hits >= MAX_HITS ? t("hitLimit") : "",
    });
  }

  const renderResults = () => {
    const groups = new Map<string, SearchHit[]>();
    for (const hit of lastHits) {
      if (!groups.has(hit.path)) groups.set(hit.path, []);
      groups.get(hit.path)!.push(hit);
    }
    readSummary = !patternInput.value ? () => "" : lastHits.length === 0
      ? () => t("noHits")
      : searchSummary(lastHits.length, groups.size);
    relabelTree(summary);

    const frag = document.createDocumentFragment();
    for (const [path, hits] of groups) {
      const collapsed = collapsedGroups.has(path);
      const header = h(
        "div",
        "sb-group",
        h("span", "sb-caret", collapsed ? "▸" : "▾"),
        h("span", "sb-name", baseName(path)),
        h("span", "sb-dirname", parentOf(path)),
        h("span", "sb-count", String(hits.length)),
      );
      header.dataset.path = path;
      header.title = path;
      frag.append(header);
      if (collapsed) continue;
      hits.forEach((hit) => {
        const row = h("div", "sb-hit", preview(hit));
        row.dataset.path = path;
        row.title = `${path}:${hit.range.start.line + 1}`;
        frag.append(row);
        hitOf.set(row, hit);
      });
    }
    results.replaceChildren(frag);
  };

  results.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const hitRow = target.closest<HTMLElement>(".sb-hit");
    const hit = hitRow && hitOf.get(hitRow);
    if (hit) {
      bus.emit("open-file", { path: hit.path, pos: hit.range.start });
      return;
    }
    const group = target.closest<HTMLElement>(".sb-group");
    if (group) {
      const path = group.dataset.path!;
      if (collapsedGroups.has(path)) collapsedGroups.delete(path);
      else collapsedGroups.add(path);
      renderResults();
    }
  });

  const runSearch = async () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const gen = ++generation;
    const query = currentQuery();
    hideConfirm();
    if (!query.pattern) {
      lastHits = [];
      showError(null);
      renderResults();
      return;
    }
    try {
      const hits = await backend.search(query);
      if (gen !== generation) return;
      lastHits = hits;
      showError(null);
    } catch (err) {
      if (gen !== generation) return;
      lastHits = [];
      showError(errorText(err));
    }
    renderResults();
  };

  const scheduleSearch = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void runSearch(), SEARCH_DELAY_MS);
  };

  patternInput.addEventListener("input", scheduleSearch);
  includeInput.addEventListener("input", scheduleSearch);
  for (const b of [caseBtn, wordBtn, regexBtn]) b.addEventListener("click", scheduleSearch);
  for (const input of [patternInput, includeInput]) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void runSearch();
    });
  }

  // ---- replace ------------------------------------------------------------
  function hideConfirm() {
    confirmBox.hidden = true;
    confirmBox.replaceChildren();
  }

  const replaceAll = async (query: SearchQuery, replacement: string) => {
    hideConfirm();
    replaceBtn.disabled = true;
    try {
      await app.saveAll();
      const result = await backend.replaceAll(query, replacement);
      await app.reloadFromDisk(result.changedPaths);
      bus.emit("status", {
        text: t("replaced", {
          replacements: t("replacements", { count: result.replacements }),
          files: t("fileCount", { count: result.filesChanged }),
        }),
      });
    } catch (err) {
      showError(errorText(err));
      bus.emit("status", { text: t("replaceError", { error: errorText(err) }), kind: "error" });
    } finally {
      replaceBtn.disabled = false;
    }
    await runSearch();
  };

  replaceBtn.addEventListener("click", async () => {
    const query = currentQuery();
    if (!query.pattern) return;
    // Confirm against fresh hits, not ones from a still pending debounce.
    await runSearch();
    if (lastHits.length === 0 || !errorBox.hidden) return;
    const replacement = replaceInput.value;
    const fileCount = new Set(lastHits.map((hit) => hit.path)).size;
    const hitCount = lastHits.length;
    const ok = h("button", "sb-confirm-ok", translatedText(() => t("replace")));
    const cancel = h("button", "sb-confirm-cancel", translatedText(() => t("cancel")));
    ok.type = cancel.type = "button";
    ok.addEventListener("click", () => void replaceAll(query, replacement));
    cancel.addEventListener("click", hideConfirm);
    confirmBox.replaceChildren(
      h(
        "div",
        "sb-confirm-text",
        translatedText(() => t("confirmReplace", {
          hits: t("hits", { count: hitCount }),
          files: t("fileCount", { count: fileCount }),
          replacement,
        })),
      ),
      h("div", "sb-confirm-buttons", ok, cancel),
    );
    confirmBox.hidden = false;
    ok.focus();
  });

  renderTree();
  renderResults();

  return {
    setProject(info) {
      files = info.files;
      main = info.main;
      expanded.clear();
      for (let dir = parentOf(main); dir; dir = parentOf(dir)) expanded.add(dir);
      lastHits = [];
      collapsedGroups.clear();
      renderTree();
      if (patternInput.value) void runSearch();
      else renderResults();
    },
    async refresh() {
      await aktualisieren();
    },
    refreshRole,
    setMain(path) {
      main = path;
      renderTree();
    },
    showSearch() {
      showTab("search");
      patternInput.focus();
      patternInput.select();
    },
    setReviewCounts(counts) {
      reviewCounts = new Map(counts.filter((c) => openItems(c) > 0).map((c) => [c.path, c]));
      // Re-rendering would drop an open name input; it picks the counts up on its next render.
      if (!bearbeitung) renderTree();
    },
    relabel() {
      relabelTree(root);
      if (searchRoot) relabelTree(searchRoot);
    },
    destroy() {
      if (timer) clearTimeout(timer);
      generation++;
      document.removeEventListener("dragover", onStrayDrop);
      document.removeEventListener("drop", onStrayDrop);
      document.removeEventListener("pointerdown", onDocPointer);
      document.removeEventListener("keydown", onDocKey);
      container.replaceChildren();
      searchHost?.replaceChildren();
    },
  };
}
