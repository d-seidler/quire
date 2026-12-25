import { register } from "../i18n";

export const t = register("collab", {
  de: {
    aiSuffix: "KI",
    appOnly: "Zusammenarbeit gibt es nur in der App",
  },
  en: {
    aiSuffix: "AI",
    appOnly: "Collaboration is only available in the app",
  },
});

// The suffix is part of the stored identity and existing history records.
export const storedAiSuffix = " (KI)";

export function displayAiName(name: string): string {
  return name.endsWith(storedAiSuffix)
    ? `${name.slice(0, -storedAiSuffix.length)} (${t("aiSuffix")})`
    : name;
}
