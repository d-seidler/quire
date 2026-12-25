// Compiler diagnostics (contract) -> @codemirror/lint diagnostics for one file.

import type { Text } from "@codemirror/state";
import type { Diagnostic as CmDiagnostic } from "@codemirror/lint";
import type { Diagnostic } from "../api/types";
import { posToOffset } from "./positions";

export function formatMessage(d: Diagnostic): string {
  return [d.message, ...d.hints.map((h) => `Hinweis: ${h}`)].join("\n");
}

export function toCmDiagnostics(doc: Text, path: string, all: Diagnostic[]): CmDiagnostic[] {
  const out: CmDiagnostic[] = [];
  for (const d of all) {
    if (d.path !== path || !d.range) continue;
    const from = posToOffset(doc, d.range.start);
    const to = Math.max(from, posToOffset(doc, d.range.end));
    out.push({ from, to, severity: d.severity, message: formatMessage(d), source: "typst" });
  }
  return out.sort((a, b) => a.from - b.from);
}
