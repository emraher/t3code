import type { PDFDocumentProxy } from "pdfjs-dist";

const MAX_HISTORY = 50;

export type PdfLocation = {
  page: number;
  offset: number;
  zoom: number | null;
  left: number;
  width: number;
};

export type PdfHistory = {
  back: readonly PdfLocation[];
  forward: readonly PdfLocation[];
};

export async function resolvePdfDestination(
  pdf: Pick<PDFDocumentProxy, "numPages" | "getDestination" | "getPageIndex">,
  destination: unknown,
): Promise<number | null> {
  try {
    const explicit: unknown =
      typeof destination === "string" ? await pdf.getDestination(destination) : destination;
    if (!Array.isArray(explicit)) return null;
    const reference: unknown = explicit[0];
    let index: number;
    if (typeof reference === "number") index = reference;
    else {
      if (
        typeof reference !== "object" ||
        reference === null ||
        !("num" in reference) ||
        !("gen" in reference)
      )
        return null;
      const { num, gen } = reference;
      if (
        typeof num !== "number" ||
        !Number.isInteger(num) ||
        num <= 0 ||
        typeof gen !== "number" ||
        !Number.isInteger(gen) ||
        gen < 0
      )
        return null;
      index = await pdf.getPageIndex({ num, gen });
    }
    return Number.isInteger(index) && index >= 0 && index < pdf.numPages ? index : null;
  } catch (cause) {
    if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "AbortException"))
      throw cause;
    return null;
  }
}

export async function measurePdfPagePrefix(
  pdf: Pick<PDFDocumentProxy, "numPages" | "getPage">,
  throughPage: number,
  knownRatios: ReadonlyMap<number, number>,
  signal: AbortSignal,
): Promise<Map<number, number>> {
  if (!Number.isInteger(throughPage) || throughPage < 0 || throughPage >= pdf.numPages)
    throw new RangeError("PDF destination page is out of bounds.");
  signal.throwIfAborted();
  const ratios = new Map(knownRatios);
  for (let index = 0; index <= throughPage; index++) {
    signal.throwIfAborted();
    if (ratios.has(index)) continue;
    const page = await pdf.getPage(index + 1);
    signal.throwIfAborted();
    const viewport = page.getViewport({ scale: 1 });
    ratios.set(index, viewport.height / viewport.width);
  }
  return ratios;
}

export function recordPdfJump(history: PdfHistory, from: PdfLocation, to: PdfLocation): PdfHistory {
  if (
    from.page === to.page &&
    from.offset === to.offset &&
    from.zoom === to.zoom &&
    from.left === to.left &&
    from.width === to.width
  )
    return history;
  return { back: [...history.back.slice(-(MAX_HISTORY - 1)), from], forward: [] };
}

export function movePdfHistory(
  history: PdfHistory,
  from: PdfLocation,
  direction: -1 | 1,
): { history: PdfHistory; target: PdfLocation | null } {
  const source = direction < 0 ? history.back : history.forward;
  const target = source.at(-1);
  if (!target) return { history, target: null };
  const remaining = source.slice(0, -1);
  const opposite = direction < 0 ? history.forward : history.back;
  const visited = [...opposite.slice(-(MAX_HISTORY - 1)), from];
  return {
    history:
      direction < 0 ? { back: remaining, forward: visited } : { back: visited, forward: remaining },
    target,
  };
}
