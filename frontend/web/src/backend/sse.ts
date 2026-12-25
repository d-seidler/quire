/** Incremental parser for the named events sent by quire-server. */
export function sseParser(emit: (event: string, data: string) => void) {
  let pending = "";
  let event = "";
  let data: string[] = [];

  return (chunk: string, final = false) => {
    pending += chunk;
    let start = 0;
    for (const match of pending.matchAll(/\r\n|\r|\n/g)) {
      const end = match.index;
      if (!final && match[0] === "\r" && end === pending.length - 1) break;
      const line = pending.slice(start, end);
      start = end + match[0].length;
      if (!line) {
        if (data.length) emit(event || "message", data.join("\n"));
        event = "";
        data = [];
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      if (field === "data") data.push(value);
    }
    pending = pending.slice(start);
  };
}

export function fetchEventStream(url: string, token: string): EventTarget & { close(): void } {
  const target = new EventTarget();
  const controller = new AbortController();
  const { signal } = controller;
  let retry: ReturnType<typeof setTimeout>;
  let delay = 1000;

  async function connect() {
    try {
      const response = await fetch(url, {
        headers: { Accept: "text/event-stream", Authorization: `Bearer ${token}` },
        credentials: "omit",
        signal,
      });
      if (signal.aborted) return;
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        await response.body?.cancel();
        throw new Error(`Invalid SSE response (${response.status})`);
      }
      target.dispatchEvent(new Event("open"));
      const parse = sseParser((type, data) => {
        if (signal.aborted) return;
        delay = 1000;
        target.dispatchEvent(new MessageEvent(type, { data }));
      });
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) {
            // Resolve a final CR that was held in case the next chunk began with LF.
            parse(decoder.decode(), true);
            break;
          }
          parse(decoder.decode(value, { stream: true }));
        }
      } finally {
        reader.releaseLock();
      }
    } catch {
      // Transport failures and clean EOF both reconnect.
    }
    if (signal.aborted) return;
    target.dispatchEvent(new Event("error"));
    if (signal.aborted) return;
    retry = setTimeout(() => void connect(), delay);
    delay = Math.min(delay * 2, 30_000);
  }

  void Promise.resolve().then(() => { if (!signal.aborted) void connect(); });
  return Object.assign(target, {
    close() {
      controller.abort();
      clearTimeout(retry);
    },
  });
}
