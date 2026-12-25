import { expect, it } from "vitest";
import { checkBundles } from "../i18n";
import "./i18n";

it("has the same keys in both languages", () => {
  expect(checkBundles()).toEqual([]);
});
