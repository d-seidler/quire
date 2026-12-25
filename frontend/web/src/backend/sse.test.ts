import { afterEach, expect, it, vi } from "vitest";
import { fetchEventStream, sseParser } from "./sse";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("parses split events, ignores keep-alives and handles CRLF split across chunks", () => {
  const emit = vi.fn();
  const parse = sseParser(emit);
  for (const chunk of [": keep-alive\r", "\n\r\neve", "nt: chat\r\ndata: {", "\r\ndata: }\r\n\r", "\nevent: project\ndata: 1\n\n"]) {
    parse(chunk);
  }
  expect(emit.mock.calls).toEqual([["chat", "{\n}"], ["project", "1"]]);
});

it("sends Bearer credentials, backs off after failures, dispatches events and stops retrying", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response("event: chat\ndata: héllo\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    }));
  vi.stubGlobal("fetch", fetch);
  const url = "https://quire.example/api/v1/events?project=p";
  const stream = fetchEventStream(url, "qt_desktop");
  const states: string[] = [];
  stream.addEventListener("open", () => states.push("open"));
  stream.addEventListener("error", () => states.push("error"));
  stream.addEventListener("chat", event => states.push((event as MessageEvent).data));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch.mock.calls[0]).toEqual([url, expect.objectContaining({
    credentials: "omit",
    headers: { Accept: "text/event-stream", Authorization: "Bearer qt_desktop" },
  })]);
  await vi.advanceTimersByTimeAsync(2999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(states).toEqual(["error", "error", "open", "héllo", "error"]);
  stream.close();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(3);
});
