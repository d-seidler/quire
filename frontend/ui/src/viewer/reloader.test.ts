import { describe, expect, it, vi } from "vitest";
import { createReloader } from "./reloader";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const loads: ReturnType<typeof deferred<string | null>>[] = [];
  const apply = vi.fn<(doc: string, version: number) => void>();
  const dispose = vi.fn<(doc: string) => void>();
  const reloader = createReloader<string>({
    load: () => {
      const d = deferred<string | null>();
      loads.push(d);
      return d.promise;
    },
    apply,
    dispose,
  });
  return { reloader, loads, apply, dispose };
}

describe("reloader", () => {
  it("applies a single load", async () => {
    const { reloader, loads, apply } = setup();
    const p = reloader.reload(1);
    loads[0].resolve("a");
    await p;
    expect(apply).toHaveBeenCalledWith("a", 1);
    expect(reloader.shownVersion).toBe(1);
  });

  it("newest wins when an older load finishes last", async () => {
    const { reloader, loads, apply, dispose } = setup();
    const p1 = reloader.reload(1);
    const p2 = reloader.reload(2);
    loads[1].resolve("b");
    await p2;
    loads[0].resolve("a");
    await p1;
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith("b", 2);
    expect(dispose).toHaveBeenCalledWith("a");
    expect(reloader.shownVersion).toBe(2);
  });

  it("newest wins when an older load finishes first", async () => {
    const { reloader, loads, apply, dispose } = setup();
    const p1 = reloader.reload(1);
    const p2 = reloader.reload(2);
    loads[0].resolve("a");
    await p1;
    expect(apply).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledWith("a");
    loads[1].resolve("b");
    await p2;
    expect(apply).toHaveBeenCalledWith("b", 2);
  });

  it("ignores versions that are not newer", async () => {
    const { reloader, loads, apply } = setup();
    const p = reloader.reload(3);
    loads[0].resolve("c");
    await p;
    await reloader.reload(3);
    await reloader.reload(2);
    expect(loads).toHaveLength(1);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("ignores an older request while a newer one is pending", async () => {
    const { reloader, loads } = setup();
    void reloader.reload(5);
    void reloader.reload(4);
    expect(loads).toHaveLength(1);
  });

  it("allows a retry after a failed load", async () => {
    const { reloader, loads, apply } = setup();
    const p = reloader.reload(1);
    loads[0].reject(new Error("kaputt"));
    await expect(p).rejects.toThrow("kaputt");
    const p2 = reloader.reload(1);
    loads[1].resolve("a");
    await p2;
    expect(apply).toHaveBeenCalledWith("a", 1);
  });

  it("does nothing when there is no PDF", async () => {
    const { reloader, loads, apply } = setup();
    const p = reloader.reload(1);
    loads[0].resolve(null);
    await p;
    expect(apply).not.toHaveBeenCalled();
    expect(reloader.shownVersion).toBe(-Infinity);
  });

  it("disposes loads that finish after stop()", async () => {
    const { reloader, loads, apply, dispose } = setup();
    const p = reloader.reload(1);
    reloader.stop();
    loads[0].resolve("a");
    await p;
    expect(apply).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledWith("a");
  });
});
