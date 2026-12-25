// What every page gets from the app (app.ts).

import type { ApiClient } from "./api/client";
import type { User } from "./api/types";

export interface PageContext {
  api: ApiClient;
  /** Signed-in user; null only on public pages (login, register). */
  me: User | null;
  /** Current path with query. */
  path: string;
  go(path: string, opts?: { replace?: boolean }): void;
  /** After login/register/logout or a profile change; re-renders the page. */
  setMe(user: User | null): void;
}
