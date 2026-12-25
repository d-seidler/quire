import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBundles, getLocale, setLocale } from "../i18n";
import { Bus, type BusEvents } from "../bus";
import { AI_USER, type CollabUser } from "../collab/types";
import { createPresenceBar, createShareDialog, initials, type PresenceEntry } from "./index";

function makeStatus() {
  return {
    me: { id: "user-1", name: "Dennis Seidler", color: "#2563eb", kind: "human" } as CollabUser,
  };
}

type ProfileApi = Parameters<typeof createShareDialog>[0];

interface FakeShare {
  api: ProfileApi;
  calls: string[];
}

function createFakeApi(): FakeShare {
  let state = makeStatus();
  const calls: string[] = [];

  const api: ProfileApi = {
    async status() {
      calls.push("status");
      return structuredClone(state);
    },
    async setUser(name: string, color: string) {
      calls.push(`setUser:${name}:${color}`);
      const updated: CollabUser = { ...state.me, name, color };
      state = { ...state, me: updated };
      return structuredClone(updated);
    },
  };

  return {
    api,
    calls,
  };
}

const initialLocale = getLocale();
beforeEach(() => setLocale("de"));
afterEach(() => setLocale(initialLocale));

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("initials", () => {
  it("handles contract cases, umlauts, single words and extra spaces", () => {
    expect(initials("Dennis Seidler")).toBe("DS");
    expect(initials("Claude (KI)")).toBe("C");
    expect(initials("")).toBe("?");
    expect(initials("   ")).toBe("?");
    expect(initials("Ada")).toBe("A");
    expect(initials("  Dennis   Seidler  ")).toBe("DS");
    expect(initials("Ümit Özkan")).toBe("ÜÖ");
    expect(initials("ärger")).toBe("Ä");
    expect(initials("Johann Sebastian Bach")).toBe("JB");
  });
});

describe("createShareDialog", () => {
  let bus: Bus;
  let events: { [K in keyof BusEvents]?: BusEvents[K][] };

  beforeEach(() => {
    bus = new Bus();
    events = {};
    for (const name of ["open-file", "status"] as const) {
      bus.on(name, (p) => ((events[name] ??= []) as unknown[]).push(p));
    }
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  const dlgEl = () => document.querySelector<HTMLDialogElement>("dialog.sh-dialog")!;

  it("relabels an open dialog and its presence bar without resetting controls", async () => {
    const fake = createFakeApi();
    const dlg = createShareDialog(fake.api, bus);
    const host = document.createElement("div");
    const presence = createPresenceBar(host, bus);
    presence.set([{ clientId: 1, user: AI_USER, file: null, self: false }]);
    try {
      await dlg.open();
      const dialog = dlgEl();
      const input = dialog.querySelector<HTMLInputElement>(".sh-name-input")!;
      input.value = "Draft name";
      input.focus();
      input.setSelectionRange(0, 5);

      setLocale("en");
      dlg.relabel();
      presence.relabel();

      expect(dialog.open).toBe(true);
      expect(dialog.textContent).toContain("Collaborate");
      expect(input.value).toBe("Draft name");
      expect(input.selectionEnd).toBe(5);
      expect(document.activeElement).toBe(input);
      expect(host.querySelector(".sh-ai-badge")?.textContent).toBe("AI");
      expect(host.querySelector(".sh-avatar")?.getAttribute("aria-label")).toBe("Claude (AI)");
      expect(checkBundles()).toEqual([]);
    } finally {
      presence.destroy();
      dlg.destroy();
    }
  });

  it("renders the local profile and closes via button, Escape and backdrop", async () => {
    const fake = createFakeApi();
    const dlg = createShareDialog(fake.api, bus);
    await dlg.open();

    const dialog = dlgEl();
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("Zusammenarbeiten");
    expect(dialog.querySelector(".sh-name-input")).toBeTruthy();

    // Close via × button
    dialog.querySelector<HTMLButtonElement>(".sh-close")!.click();
    expect(dialog.open).toBe(false);

    // Reopen and close via Escape
    await dlg.open();
    expect(dialog.open).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(dialog.open).toBe(false);

    // Reopen and close via backdrop click
    await dlg.open();
    expect(dialog.open).toBe(true);
    dialog.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(dialog.open).toBe(false);

    dlg.destroy();
    expect(document.querySelector("dialog.sh-dialog")).toBeNull();
  });

  it("updates user name (trimmed, non-empty) and colour swatches via setUser", async () => {
    const fake = createFakeApi();
    const dlg = createShareDialog(fake.api, bus);
    await dlg.open();

    const dialog = dlgEl();
    const swatches = dialog.querySelectorAll<HTMLButtonElement>(".sh-swatch");
    expect(swatches).toHaveLength(8);
    expect(dialog.querySelector('.sh-swatch[aria-pressed="true"]')?.getAttribute("data-color")).toBe("#2563eb");

    const nameInput = dialog.querySelector<HTMLInputElement>(".sh-name-input")!;
    // Empty/whitespace-only should be ignored and restored
    nameInput.value = "   ";
    nameInput.dispatchEvent(new Event("blur"));
    await flush();
    expect(fake.calls.filter((c) => c.startsWith("setUser:"))).toHaveLength(0);
    expect(nameInput.value).toBe("Dennis Seidler");

    // Valid trimmed name saves on change without duplicate call on blur
    nameInput.value = "  Ada Lovelace  ";
    nameInput.dispatchEvent(new Event("change"));
    nameInput.dispatchEvent(new Event("blur"));
    await flush();
    expect(fake.calls).toContain("setUser:Ada Lovelace:#2563eb");
    expect(fake.calls.filter((c) => c.startsWith("setUser:"))).toHaveLength(1);

    // Click another colour swatch
    const targetSwatch = swatches[2];
    const targetColor = targetSwatch.dataset.color!;
    targetSwatch.click();
    await flush();
    expect(fake.calls).toContain(`setUser:Ada Lovelace:${targetColor}`);
    expect(
      dialog.querySelector(`.sh-swatch[data-color="${targetColor}"]`)?.getAttribute("aria-pressed"),
    ).toBe("true");

    dlg.destroy();
  });

  it("reports profile errors in the dialog and on the status bus", async () => {
    const fake = createFakeApi();
    vi.spyOn(fake.api, "status").mockRejectedValueOnce(new Error("Profile unavailable"));
    const dialog = createShareDialog(fake.api, bus);
    await dialog.open();
    const error = dlgEl().querySelector<HTMLElement>(".sh-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("Profile unavailable");
    expect(events.status).toContainEqual({ text: "Profile unavailable", kind: "error" });
    dialog.destroy();
  });
});

describe("createPresenceBar", () => {
  let container: HTMLElement;
  let bus: Bus;
  let opened: BusEvents["open-file"][];

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    bus = new Bus();
    opened = [];
    bus.on("open-file", (p) => opened.push(p));
  });

  afterEach(() => {
    container.remove();
  });

  const entry = (id: number, name: string, color: string, file: string | null, self = false, kind: "human" | "ai" = "human"): PresenceEntry => ({
    clientId: id,
    user: { id: `u-${id}`, name, color, kind },
    file,
    self,
  });

  it("orders others first and self last with outline, shows tooltips and AI badge", () => {
    const bar = createPresenceBar(container, bus);
    bar.set([
      entry(1, "Dennis Seidler", "#2563eb", "main.typ", true),
      { clientId: 2, user: AI_USER, file: "kapitel/a.typ", self: false },
      entry(3, "Ada Lovelace", "#15803d", null, false),
    ]);

    const avatars = [...container.querySelectorAll<HTMLButtonElement>(".sh-avatar")];
    expect(avatars).toHaveLength(3);

    // Others first, self last
    expect(avatars.map((a) => a.querySelector(".sh-avatar-initials")!.textContent)).toEqual(["C", "AL", "DS"]);
    expect(avatars[2].classList.contains("sh-avatar-self")).toBe(true);
    expect(avatars[0].classList.contains("sh-avatar-self")).toBe(false);

    // AI badge on Claude only
    expect(avatars[0].querySelector(".sh-ai-badge")?.textContent).toBe("KI");
    expect(avatars[1].querySelector(".sh-ai-badge")).toBeNull();
    expect(avatars[2].querySelector(".sh-ai-badge")).toBeNull();

    // Tooltips and background colour
    expect(avatars[0].title).toBe("Claude (KI) – kapitel/a.typ");
    expect(avatars[1].title).toBe("Ada Lovelace");
    expect(avatars[2].title).toBe("Dennis Seidler – main.typ");
    expect(avatars[0].style.backgroundColor).toBeTruthy();

    bar.destroy();
    expect(container.children).toHaveLength(0);
  });

  it("caps at 6 avatars and shows +n for overflow", () => {
    const bar = createPresenceBar(container, bus);
    const list: PresenceEntry[] = [
      entry(0, "Ich Selbst", "#2563eb", "main.typ", true),
      ...Array.from({ length: 7 }, (_, i) => entry(i + 1, `Person ${i + 1}`, "#15803d", `f${i + 1}.typ`)),
    ];
    bar.set(list);

    const avatars = [...container.querySelectorAll<HTMLButtonElement>(".sh-avatar")];
    expect(avatars).toHaveLength(6);
    expect(avatars[5].classList.contains("sh-avatar-self")).toBe(true);

    const more = container.querySelector(".sh-presence-more")!;
    expect(more.textContent).toBe("+2");

    bar.destroy();
  });

  it("emits open-file on click only for others with a file", () => {
    const bar = createPresenceBar(container, bus);
    bar.set([
      entry(1, "Dennis Seidler", "#2563eb", "main.typ", true),
      entry(2, "Ada Lovelace", "#15803d", "kapitel/a.typ", false),
      entry(3, "Bob", "#dc2626", null, false),
    ]);

    const avatars = [...container.querySelectorAll<HTMLButtonElement>(".sh-avatar")];
    // Bob (no file)
    avatars[1].click();
    // Self (Dennis)
    avatars[2].click();
    expect(opened).toEqual([]);

    // Ada (other with file)
    avatars[0].click();
    expect(opened).toEqual([{ path: "kapitel/a.typ" }]);

    bar.destroy();
  });
});
