import type { HistoryApi, Version } from "@quire/ui/collab/types";
import type { ApiClient } from "../api/client";

export function query(params: Record<string, string | number | undefined>): string {
  const pairs = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`);
  return pairs.length ? `?${pairs.join("&")}` : "";
}

export function projectRequests(api: ApiClient, projectId: string) {
  const base = `/projects/${encodeURIComponent(projectId)}`;
  const request = (method: string, path: string, body?: unknown) => api.fetch(method, base + path, body);
  const json = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const text = await (await request(method, path, body)).text();
    return (text ? JSON.parse(text) : undefined) as T;
  };
  const file = (path: string) => `/file${query({ path })}`;
  const history: HistoryApi = {
    list: (limit, before) => json("GET", `/history${query({ limit, before })}`),
    version: rev => json("GET", `/history/version${query({ rev })}`),
    diff: (from, to, path) => json("GET", `/history/diff${query({ from, to, path })}`),
    async fileAt(rev, path) {
      try {
        return await (await request("GET", `/history/file${query({ rev, path })}`)).arrayBuffer();
      } catch {
        return null;
      }
    },
    snapshot: async message => await json<Version | null>("POST", "/history/snapshot", { message }) ?? null,
    label: (rev, name) => json("POST", "/history/label", { rev, name }),
    unlabel: (rev, name) => json("POST", "/history/unlabel", { rev, name }),
    restore: async (rev, path) => await json<Version | null>("POST", "/history/restore", { rev, path }) ?? null,
    note: (author, text) => json("POST", "/history/note", { author, text }),
  };
  return {
    base, request, json, file, history,
    fetchFile: async (path: string) => (await request("GET", file(path))).arrayBuffer(),
  };
}
