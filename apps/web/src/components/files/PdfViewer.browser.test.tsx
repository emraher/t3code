import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import "~/index.css";

// Vite serves the worker module through its transform with an inline source map (6.8 MB for
// a 1.3 MB file), which dominated this test under CPU contention. A blob of the raw file is the
// same code without the dev-server cost.
vi.mock(import("pdfjs-dist/build/pdf.worker.min.mjs?url"), async () => {
  const { default: source } = await import("pdfjs-dist/build/pdf.worker.min.mjs?raw");
  return {
    default: URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
  };
});

// Holds one page's Find text until the test opens it, so a scan can be observed mid-flight.
const findGate = vi.hoisted(() => ({ page: 0, open: () => {}, opened: Promise.resolve() }));
const navigationRead = vi.hoisted(() => ({
  page: 0,
  destination: "",
  entered: () => {},
  completed: () => {},
  gate: Promise.resolve(),
}));
function delayNavigationRead(options: { page?: number; destination?: string }) {
  const entered = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  Object.assign(navigationRead, {
    page: options.page ?? 0,
    destination: options.destination ?? "",
    entered: () => entered.resolve(),
    completed: () => completed.resolve(),
    gate: gate.promise,
  });
  return {
    entered: entered.promise,
    completed: completed.promise,
    release: () => gate.resolve(),
    [Symbol.dispose]() {
      navigationRead.page = 0;
      navigationRead.destination = "";
      gate.resolve();
    },
  };
}
vi.mock(import("./pdfDocument"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    openPdf: (bytes) => {
      const task = actual.openPdf(bytes);
      const promise = task.promise.then((document) => {
        const getDestination = document.getDestination.bind(document);
        document.getDestination = async (name) => {
          const delayed = name === navigationRead.destination;
          if (delayed) {
            navigationRead.entered();
            await navigationRead.gate;
          }
          const result = await getDestination(name);
          if (delayed) navigationRead.completed();
          return result;
        };
        const getPage = document.getPage.bind(document);
        document.getPage = async (number) => {
          const delayed = number === navigationRead.page;
          if (delayed) {
            navigationRead.entered();
            await navigationRead.gate;
          }
          const page = await getPage(number);
          if (delayed) navigationRead.completed();
          const getTextContent = page.getTextContent.bind(page);
          page.getTextContent = async (params) => {
            if (number === findGate.page) await findGate.opened;
            return getTextContent(params);
          };
          return page;
        };
        return document;
      });
      return Object.defineProperty(task, "promise", { value: promise });
    },
  };
});

import type { PDFDocumentProxy } from "pdfjs-dist";
import { PdfSidebar } from "./PdfSidebar";
import PdfViewer from "./PdfViewer";

// Page 1 is a short banner whose title is drawn in two runs with a font change, so pdf.js
// splits it into two text spans. Page 2 is a letter page rotated a quarter turn.
function testPdf(
  pages: { box: string; rotate: number; text: string; annots?: string }[] = [
    {
      box: "0 0 612 140",
      rotate: 0,
      text: "BT /F1 24 Tf 30 70 Td (Quarter) Tj /F2 24 Tf (ly outlook) Tj ET",
    },
    { box: "0 0 612 792", rotate: 90, text: "BT /F1 24 Tf 30 700 Td (Budget and risks) Tj ET" },
  ],
  outline = false,
) {
  const fonts = 3 + pages.length * 2;
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${outline ? `/Outlines ${fonts + 2} 0 R /Dests << /budget [${3 + (pages.length - 1) * 2} 0 R /Fit] >>` : ""} >>`,
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ")}] >>`,
    ...pages.flatMap(({ box, rotate, text, annots = "" }, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Rotate ${rotate}${annots && ` /Annots [${annots}]`} /Resources << /Font << /F1 ${fonts} 0 R /F2 ${fonts + 1} 0 R >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  if (outline)
    objects.push(
      `<< /Type /Outlines /First ${fonts + 3} 0 R /Last ${fonts + 3} 0 R /Count 2 >>`,
      `<< /Title (Overview) /Parent ${fonts + 2} 0 R /Dest [3 0 R /Fit] /First ${fonts + 4} 0 R /Last ${fonts + 4} 0 R /Count 1 >>`,
      `<< /Title (Budget and risks) /Parent ${fonts + 3} 0 R /Dest (budget) >>`,
    );
  let source = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(source.length);
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([source], { type: "application/pdf" });
}

it("fits the width, then finds split and rotated text and jumps to its page", async () => {
  const url = URL.createObjectURL(testPdf());
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:500px;height:600px";
    await using screen = await render(<PdfViewer src={url} title="Planning PDF" />, {
      container,
    });
    // The milestone is pdf.js booting its worker and parsing the document, not a frame count.
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    const region = screen.container.querySelector<HTMLElement>('[role="region"]')!;
    // Fit width follows the measured viewport, which settles once the scrollbar appears.
    await vi.waitFor(() => {
      const canvas = region.querySelector('canvas[aria-label="Page 1"]')!;
      expect(canvas.getBoundingClientRect().width).toBe(region.clientWidth - 32);
      expect(region.scrollWidth).toBe(region.clientWidth);
    });

    const find = screen.getByRole("searchbox", { name: "Find in PDF" });
    await expect.element(find).not.toBeInTheDocument();
    region.focus();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    await expect.element(find).toHaveFocus();
    await find.fill("quarterly outlook");
    await expect.element(screen.getByRole("status")).toHaveTextContent("1/1");
    await vi.waitFor(() =>
      expect(
        Array.from(region.querySelectorAll(".pdf-find-match"), (span) => span.textContent),
      ).toEqual(["Quarter", "ly outlook"]),
    );

    await find.fill("budget");
    await expect.element(screen.getByText("2 / 2 pages")).toBeVisible();
    await expect.element(screen.getByRole("status")).toHaveTextContent("1/1");
    const rotated = await vi.waitFor(() => {
      const span = Array.from(region.querySelectorAll("[data-pdf-text-layer] span")).find(
        (node) => node.textContent === "Budget and risks",
      );
      expect(span).toBeDefined();
      return span!;
    });
    // The rotated page's text runs top to bottom inside the page, so a selection lands on it.
    const textBounds = rotated.getBoundingClientRect();
    const pageBounds = rotated.closest("[data-pdf-text-layer]")!.getBoundingClientRect();
    expect(textBounds.height).toBeGreaterThan(textBounds.width);
    expect(textBounds.width).toBeGreaterThan(0);
    expect(textBounds.left).toBeGreaterThanOrEqual(pageBounds.left - 1);
    expect(textBounds.top).toBeGreaterThanOrEqual(pageBounds.top - 1);
    expect(textBounds.right).toBeLessThanOrEqual(pageBounds.right + 1);
    expect(textBounds.bottom).toBeLessThanOrEqual(pageBounds.bottom + 1);
    expect(getComputedStyle(rotated).userSelect).toBe("text");
    const range = document.createRange();
    range.selectNodeContents(rotated);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString()).toBe("Budget and risks");
    selection.removeAllRanges();

    await userEvent.keyboard("{Escape}");
    await expect.element(find).not.toBeInTheDocument();
    await expect.element(screen.getByRole("region", { name: "Planning PDF" })).toHaveFocus();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    await expect.element(find).toHaveFocus();
    await expect.element(find).toHaveValue("");
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("offers to load a large remote PDF and reports an unavailable PDF separately", async () => {
  const url = "https://files.example.test/planning.pdf";
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
    async () =>
      new Response(testPdf(), {
        headers: { "content-length": String(51 * 1024 * 1024) },
      }),
  );
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    input === url ? fetch(input, init) : originalFetch(input, init),
  );
  try {
    await using screen = await render(
      <PdfViewer src={url} title="Remote PDF" actions={<button type="button">Save file</button>} />,
    );
    const saveFile = screen.getByRole("button", { name: "Save file", exact: true });
    await expect
      .element(screen.getByText("This file is too large to preview.", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("51.0 MB", { exact: true })).toBeVisible();
    await expect.element(saveFile).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Next page" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
    const region = screen.getByRole("region", { name: "Remote PDF" });
    (region.element() as HTMLElement).focus();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    await expect
      .element(screen.getByRole("searchbox", { name: "Find in PDF" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Load anyway" }).click();
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    await expect.element(saveFile).toBeVisible();

    await screen.rerender(<PdfViewer key="local" src={url} title="Local PDF" isLocalFile />);
    await expect.element(screen.getByText("1 / 2 pages"), { timeout: 10_000 }).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(3);

    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await screen.rerender(<PdfViewer key="missing" src={url} title="Missing PDF" />);
    await expect
      .element(screen.getByText("This file is unavailable.", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Load anyway" }))
      .not.toBeInTheDocument();

    fetch
      .mockResolvedValueOnce(new Response(null, { status: 413 }))
      .mockResolvedValueOnce(
        new Response(null, { headers: { "content-length": String(75 * 1024 * 1024) } }),
      );
    await screen.rerender(<PdfViewer key="probe" src={url} title="PDF with no size header" />);
    await expect.element(screen.getByText("75.0 MB", { exact: true })).toBeVisible();
    expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: "HEAD" }));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("navigates an embedded outline and thumbnails without losing mixed-size page positions", async () => {
  const url = URL.createObjectURL(
    testPdf(
      Array.from({ length: 8 }, (_, index) => ({
        box: index === 0 ? "0 0 612 140" : "0 0 612 792",
        rotate: index === 4 ? 90 : 0,
        text: `BT /F1 24 Tf 30 70 Td (Study page ${index + 1}) Tj ET`,
      })),
      true,
    ),
  );
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:760px;height:500px";
    await using screen = await render(<PdfViewer src={url} title="Study PDF" />, { container });
    await expect.element(screen.getByText("1 / 8 pages"), { timeout: 10_000 }).toBeVisible();

    await screen.getByRole("button", { name: "Show PDF navigation" }).click();
    await screen.getByRole("button", { name: "Budget and risks", exact: true }).click();
    await expect.element(screen.getByText("8 / 8 pages")).toBeVisible();

    await screen.getByRole("tab", { name: "Pages", exact: true }).click();
    const thumbnails = screen.getByRole("tabpanel", { name: "Pages", exact: true });
    await thumbnails.getByRole("button", { name: "Go to page 5", exact: true }).click();
    await expect.element(screen.getByText("5 / 8 pages")).toBeVisible();

    await screen.getByRole("button", { name: "Back in PDF", exact: true }).click();
    await expect.element(screen.getByText("8 / 8 pages")).toBeVisible();
    const back = screen.getByRole("button", { name: "Back in PDF", exact: true });
    (back.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("1 / 8 pages")).toBeVisible();
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "Study PDF", exact: true }).element(),
    );
    await screen.getByRole("button", { name: "Forward in PDF", exact: true }).click();
    await expect.element(screen.getByText("8 / 8 pages")).toBeVisible();
    const forward = screen.getByRole("button", { name: "Forward in PDF", exact: true });
    (forward.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("5 / 8 pages")).toBeVisible();
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "Study PDF", exact: true }).element(),
    );

    const page = screen.getByRole("textbox", { name: "Page number", exact: true });
    await page.fill("2");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("2 / 8 pages")).toBeVisible();
    await screen.getByRole("button", { name: "Hide PDF navigation" }).click();
    await expect.element(screen.getByText("2 / 8 pages")).toBeVisible();
    const region = screen.getByRole("region", { name: "Study PDF", exact: true }).element();
    await vi.waitFor(() => {
      const canvas = region.querySelector('canvas[aria-label="Page 2"]')!;
      expect(canvas.getBoundingClientRect().width).toBe(region.clientWidth - 32);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("cancels virtual thumbnail jobs and releases page resources when rows leave or the pane closes", async () => {
  const cleanups: number[] = [];
  const paints: { page: number; cancel: ReturnType<typeof vi.fn> }[] = [];
  const requested: number[] = [];
  const pdf = {
    numPages: 100,
    getOutline: async () => [],
    getPage: async (number: number) => {
      requested.push(number);
      return {
        getViewport: ({ scale }: { scale: number }) => ({
          width: 100 * scale,
          height: 120 * scale,
        }),
        render: () => {
          const pending = Promise.withResolvers<void>();
          const cancel = vi.fn(() => pending.reject(new DOMException("Cancelled", "AbortError")));
          paints.push({ page: number, cancel });
          return { promise: pending.promise, cancel };
        },
        cleanup: () => cleanups.push(number),
      };
    },
  } as unknown as PDFDocumentProxy;
  const sidebar = (open: boolean) => (
    <div style={{ display: "flex", width: 400, height: 380 }}>
      <PdfSidebar
        document={pdf}
        open={open}
        current={0}
        onNavigate={() => {}}
        onNavigateDestination={() => {}}
      />
    </div>
  );
  await using screen = await render(sidebar(true));
  const showPages = screen.getByRole("button", { name: "Show pages", exact: true });
  await expect.element(showPages).toBeVisible();
  (showPages.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(document.activeElement).toBe(
    screen.getByRole("tab", { name: "Pages", exact: true }).element(),
  );
  await vi.waitFor(() => expect(paints).toHaveLength(1));
  const first = screen
    .getByRole("button", { name: "Go to page 1", exact: true })
    .element()
    .querySelector("canvas")!;
  expect(first.width).toBeGreaterThan(0);
  const panel = screen.getByRole("tabpanel", { name: "Pages", exact: true }).element();
  const scroller = panel.firstElementChild as HTMLElement;
  await act(() => {
    scroller.scrollTop = 166 * 50;
    scroller.dispatchEvent(new Event("scroll"));
  });
  await vi.waitFor(() => expect(paints[0]!.cancel).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(cleanups).toContain(1));
  expect(first.width).toBe(0);
  expect(first.height).toBe(0);
  await vi.waitFor(() => expect(paints).toHaveLength(2));
  expect(requested).toEqual([1, 49]);
  expect(panel.querySelectorAll("canvas").length).toBeLessThan(10);
  const second = panel.querySelector("canvas")!;
  await screen.rerender(sidebar(false));
  await vi.waitFor(() => expect(paints[1]!.cancel).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(cleanups).toContain(49));
  expect(second.width).toBe(0);
  expect(second.height).toBe(0);
});

it("does not let an old outline resolution replace a later page jump", async () => {
  const url = URL.createObjectURL(
    testPdf(
      Array.from({ length: 4 }, (_, index) => ({
        box: "0 0 612 792",
        rotate: 0,
        text: `BT /F1 24 Tf 30 70 Td (Page ${index + 1}) Tj ET`,
      })),
      true,
    ),
  );
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:760px;height:500px";
    await using screen = await render(<PdfViewer src={url} title="Delayed outline" />, {
      container,
    });
    await expect.element(screen.getByText("1 / 4 pages"), { timeout: 10_000 }).toBeVisible();
    let page = screen.getByRole("textbox", { name: "Page number", exact: true });
    await page.fill("4");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("4 / 4 pages")).toBeVisible();
    page = screen.getByRole("textbox", { name: "Page number", exact: true });
    await page.fill("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("1 / 4 pages")).toBeVisible();
    using delayed = delayNavigationRead({ destination: "budget" });
    await screen.getByRole("button", { name: "Show PDF navigation" }).click();
    await screen.getByRole("button", { name: "Budget and risks", exact: true }).click();
    await delayed.entered;
    page = screen.getByRole("textbox", { name: "Page number", exact: true });
    await page.fill("2");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("2 / 4 pages")).toBeVisible();
    await act(async () => {
      delayed.release();
      await delayed.completed;
    });
    await expect.element(screen.getByText("2 / 4 pages")).toBeVisible();
  } finally {
    URL.revokeObjectURL(url);
  }
});

it("keeps a newer zoom choice when a distant page is still being measured", async () => {
  const url = URL.createObjectURL(
    testPdf(
      Array.from({ length: 8 }, (_, index) => ({
        box: "0 0 612 792",
        rotate: 0,
        text: `BT /F1 24 Tf 30 70 Td (Page ${index + 1}) Tj ET`,
      })),
    ),
  );
  try {
    const container = document.createElement("div");
    container.style.cssText = "display:flex;width:760px;height:500px";
    await using screen = await render(
      <PdfViewer
        src={url}
        title="Delayed page"
        initialView={{ page: 0, offset: 0, zoom: 1, left: 0 }}
      />,
      { container },
    );
    await expect.element(screen.getByText("1 / 8 pages"), { timeout: 10_000 }).toBeVisible();
    using delayed = delayNavigationRead({ page: 8 });
    await screen.getByRole("textbox", { name: "Page number", exact: true }).fill("8");
    await userEvent.keyboard("{Enter}");
    await delayed.entered;
    await screen.getByRole("button", { name: "Zoom in", exact: true }).click();
    await expect.element(screen.getByText("125%", { exact: true })).toBeVisible();
    await act(async () => {
      delayed.release();
      await delayed.completed;
    });
    await expect.element(screen.getByText("125%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("1 / 8 pages")).toBeVisible();
  } finally {
    URL.revokeObjectURL(url);
  }
});
