import type { PDFDocumentProxy } from "pdfjs-dist";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  measurePdfPagePrefix,
  movePdfHistory,
  recordPdfJump,
  resolvePdfDestination,
  type PdfHistory,
  type PdfLocation,
} from "./pdfNavigation";

function page(width: number, height: number) {
  return { getViewport: vi.fn(() => ({ width, height })) } as unknown as Awaited<
    ReturnType<PDFDocumentProxy["getPage"]>
  >;
}

function location(page: number, offset = 0): PdfLocation {
  return { page, offset, zoom: null, left: 0, width: 600 };
}

describe("resolvePdfDestination", () => {
  it("resolves named and explicit destinations to bounded zero-based pages", async () => {
    const ref = { num: 9, gen: 0 };
    const pdf = {
      numPages: 4,
      getDestination: async () => [ref, { name: "XYZ" }, 0, 800, null],
      getPageIndex: async () => 2,
    };

    expect(await resolvePdfDestination(pdf, "chapter")).toBe(2);
    expect(await resolvePdfDestination(pdf, [ref, { name: "Fit" }])).toBe(2);
    expect(await resolvePdfDestination(pdf, [0, { name: "Fit" }])).toBe(0);
    expect(await resolvePdfDestination(pdf, [3, { name: "Fit" }])).toBe(3);

    for (const invalid of [
      null,
      undefined,
      2,
      [],
      [null],
      [{}],
      [{ num: 9 }],
      [{ num: 9, gen: -1 }],
      [-1],
      [4],
      [1.5],
      [NaN],
      [Infinity],
    ])
      expect(await resolvePdfDestination(pdf, invalid)).toBeNull();
    for (const index of [-1, 4, 1.5, NaN])
      expect(
        await resolvePdfDestination({ ...pdf, getPageIndex: async () => index }, [ref]),
      ).toBeNull();
  });

  it("ignores missing or broken destinations while preserving cancellation", async () => {
    const ref = { num: 9, gen: 0 };
    const pdf = {
      numPages: 4,
      getDestination: async () => null,
      getPageIndex: async () => 2,
    };
    expect(await resolvePdfDestination(pdf, "missing")).toBeNull();
    for (const error of [
      new Error("bad destination"),
      new DOMException("cancelled", "AbortError"),
      Object.assign(new Error("cancelled"), { name: "AbortException" }),
    ]) {
      const broken = async () => {
        throw error;
      };
      for (const [document, destination] of [
        [{ ...pdf, getDestination: broken }, "chapter"],
        [{ ...pdf, getPageIndex: broken }, [ref]],
      ] as const) {
        const result = resolvePdfDestination(document, destination);
        if (error.name === "Error") expect(await result).toBeNull();
        else await expect(result).rejects.toBe(error);
      }
    }
  });
});

describe("measurePdfPagePrefix", () => {
  it("loads missing mixed-size geometry sequentially without changing the existing cache", async () => {
    const release = Promise.withResolvers<void>();
    const known = new Map([
      [1, 792 / 612],
      [4, 1],
    ]);
    const getPage = vi.fn(async (number: number) => {
      if (number === 1) {
        await release.promise;
      }
      return number === 1 ? page(612, 140) : page(792, 612);
    });
    const result = measurePdfPagePrefix(
      { numPages: 5, getPage },
      2,
      known,
      new AbortController().signal,
    );
    expect(getPage.mock.calls.map(([number]) => number)).toEqual([1]);
    release.resolve();

    expect(await result).toEqual(
      new Map([
        [1, 792 / 612],
        [4, 1],
        [0, 140 / 612],
        [2, 612 / 792],
      ]),
    );
    expect(getPage.mock.calls.map(([number]) => number)).toEqual([1, 3]);
    expect(known).toEqual(
      new Map([
        [1, 792 / 612],
        [4, 1],
      ]),
    );
  });

  it("rejects an invalid target before loading any page", async () => {
    const getPage = vi.fn(async () => page(612, 792));
    for (const through of [-1, 2, 0.5, NaN, Infinity])
      await expect(
        measurePdfPagePrefix(
          { numPages: 2, getPage },
          through,
          new Map(),
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(RangeError);
    expect(getPage).not.toHaveBeenCalled();
  });

  it("stops before loading or publishing geometry when cancelled", async () => {
    const controller = new AbortController();
    const loaded = Promise.withResolvers<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>>();
    const first = page(612, 792);
    const getPage = vi.fn(() => loaded.promise);
    const known = new Map([[2, 1]]);
    const result = measurePdfPagePrefix({ numPages: 3, getPage }, 1, known, controller.signal);
    expect(getPage).toHaveBeenCalledTimes(1);
    controller.abort();
    loaded.resolve(first);
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(first.getViewport).not.toHaveBeenCalled();
    expect(getPage).toHaveBeenCalledTimes(1);
    expect(known).toEqual(new Map([[2, 1]]));

    getPage.mockClear();
    await expect(
      measurePdfPagePrefix({ numPages: 3, getPage }, 1, known, controller.signal),
    ).rejects.toBe(controller.signal.reason);
    expect(getPage).not.toHaveBeenCalled();
  });
});

describe("PDF reading history", () => {
  it("captures manually scrolled locations on Back and Forward, then clears a new branch", () => {
    const initial = location(0, 20);
    const destination = location(3);
    const empty: PdfHistory = { back: [], forward: [] };
    const jumped = recordPdfJump(empty, initial, destination);
    expect(jumped).toEqual({ back: [initial], forward: [] });
    expect(empty).toEqual({ back: [], forward: [] });

    const scrolled = { ...location(4, 75), zoom: 1.5, left: 30, width: 900 };
    const back = movePdfHistory(jumped, scrolled, -1);
    expect(back).toEqual({ target: initial, history: { back: [], forward: [scrolled] } });
    const scrolledAgain = location(1, 10);
    const forward = movePdfHistory(back.history, scrolledAgain, 1);
    expect(forward).toEqual({ target: scrolled, history: { back: [scrolledAgain], forward: [] } });

    const returned = movePdfHistory(forward.history, scrolled, -1);
    expect(recordPdfJump(returned.history, scrolledAgain, location(5))).toEqual({
      back: [scrolledAgain],
      forward: [],
    });
  });

  it("preserves empty stacks and same-location jumps without discarding Forward", () => {
    const current = location(2, 40);
    const empty: PdfHistory = { back: [], forward: [] };
    for (const direction of [-1, 1] as const)
      expect(movePdfHistory(empty, current, direction)).toEqual({ history: empty, target: null });
    const history: PdfHistory = { back: [location(0)], forward: [location(4)] };
    expect(recordPdfJump(history, current, { ...current })).toEqual(history);
    expect(recordPdfJump(history, current, { ...current, offset: 0 })).toEqual({
      back: [location(0), current],
      forward: [],
    });
  });

  it("retains the most recent 50 entries without mutating previous stacks", () => {
    let history: PdfHistory = { back: [], forward: [] };
    for (let index = 0; index < 60; index++)
      history = recordPdfJump(history, location(index), location(index + 1));
    const jumped = history;
    expect(history.back).toEqual(Array.from({ length: 50 }, (_, index) => location(index + 10)));
    let current = location(60);
    for (let index = 0; index < 50; index++) {
      const moved = movePdfHistory(history, current, -1);
      history = moved.history;
      current = moved.target!;
    }
    expect(history.back).toEqual([]);
    expect(history.forward).toHaveLength(50);
    expect(history.forward[0]).toEqual(location(60));
    expect(history.forward.at(-1)).toEqual(location(11));
    expect(jumped.back).toHaveLength(50);
    expect(jumped.forward).toEqual([]);
  });
});
