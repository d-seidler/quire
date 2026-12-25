import { expect, it, vi } from "vitest";
import { createCompileClient } from "./client";
import type { Request, Response } from "./protocol";

it("waits for each reply before sending the next request", async () => {
  const messages: Request[] = [];
  const worker = {
    postMessage(request: Request) { messages.push(request); },
    onmessage: (_event: { data: Response }) => {},
    terminate: vi.fn(),
  };
  const client = createCompileClient({ worker: worker as unknown as Worker });
  client.setText("main.typ", "Hello");
  const result = client.compile();
  await vi.waitFor(() => expect(messages.map(m => m.type)).toEqual(["init"]));
  expect(messages[0]).toMatchObject({ main: "main.typ", apiBase: "/api/v1" });
  worker.onmessage({ data: { id: messages[0].id, ok: true, type: "done" } });
  await vi.waitFor(() => expect(messages).toHaveLength(2));
  expect(messages[1].type).toBe("setText");
  worker.onmessage({ data: { id: messages[1].id, ok: true, type: "done" } });
  await vi.waitFor(() => expect(messages).toHaveLength(3));
  const outcome = { ok: true, pdfVersion: 1, pageCount: 1, durationMs: 42, diagnostics: [] };
  worker.onmessage({ data: { id: messages[2].id, ok: true, type: "compiled", outcome } });
  expect(await result).toEqual(outcome);
  const pending = client.pdf();
  client.dispose();
  await expect(pending).rejects.toThrow("disposed");
  expect(worker.terminate).toHaveBeenCalledOnce();
});
