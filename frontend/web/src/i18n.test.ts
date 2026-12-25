import { describe, expect, it } from "vitest";
import { checkBundles } from "@quire/ui/i18n";
import { ApiError } from "./api/client";
import { errorMessage, t } from "./i18n";
import type { ErrorCode } from "./api/types";

const CODES: ErrorCode[] = [
  "invalid", "unauthenticated", "bad_credentials", "csrf", "forbidden", "disabled", "not_found",
  "conflict", "expired", "too_large", "rate_limited", "registration_closed", "internal",
];

describe("web texts", () => {
  it("have the same keys in both languages", () => {
    expect(checkBundles().filter((p) => p.startsWith("web."))).toEqual([]);
  });

  it("translate every error code", () => {
    for (const code of CODES) {
      expect(errorMessage(new ApiError(code, 400, "x"))).toBe(t(`err_${code}`));
      expect(t(`err_${code}`)).not.toBe(`err_${code}`);
    }
  });
});
