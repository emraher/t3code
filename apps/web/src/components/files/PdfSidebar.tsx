import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { ChevronDownIcon, ChevronRightIcon, ListTreeIcon, PanelsTopLeftIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { Button } from "~/components/ui/button";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

type OutlineData = {
  title: string;
  dest: unknown;
  url?: string | null | undefined;
  count?: number | undefined;
  items: readonly OutlineData[];
};

type OutlineItem = Omit<OutlineData, "items"> & {
  id: string;
  items: readonly OutlineItem[];
};

function outlineItems(items: readonly OutlineData[], parent = ""): OutlineItem[] {
  return items.map((item, index) => {
    const id = `${parent}/${index}`;
    return { ...item, id, items: outlineItems(item.items, id) };
  });
}

const THUMBNAIL_ROW_HEIGHT = 166;
const thumbnailJobs = new WeakMap<PDFDocumentProxy, Promise<void>>();

function PdfThumbnail(props: { document: PDFDocumentProxy; index: number }) {
  const gt = useGT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const { document: pdf, index } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Serialize PDF.js thumbnail paints and cancel jobs when virtual rows leave the sidebar.
  useEffect(() => {
    let cancelled = false;
    let loadedPage: Awaited<ReturnType<PDFDocumentProxy["getPage"]>> | undefined;
    let paint: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    const shown = canvas.current;
    const job = (thumbnailJobs.get(pdf) ?? Promise.resolve())
      .then(async () => {
        if (cancelled || !shown) return;
        const page = await pdf.getPage(index + 1);
        loadedPage = page;
        if (cancelled) return;
        const natural = page.getViewport({ scale: 1 });
        const scale = Math.min(112 / natural.width, 138 / natural.height);
        const viewport = page.getViewport({ scale });
        const ratio = Math.min(1.5, window.devicePixelRatio || 1);
        shown.width = Math.ceil(viewport.width * ratio);
        shown.height = Math.ceil(viewport.height * ratio);
        paint = page.render({
          canvas: shown,
          viewport,
          transform: [ratio, 0, 0, ratio, 0, 0],
          background: "white",
        });
        await paint.promise;
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        loadedPage?.cleanup();
      });
    thumbnailJobs.set(pdf, job);
    return () => {
      cancelled = true;
      paint?.cancel();
      void job.finally(() => {
        if (shown) {
          shown.width = 0;
          shown.height = 0;
        }
      });
    };
  }, [pdf, index]);
  return failed ? (
    <span className="px-2 text-center text-2xs text-muted-foreground">{gt`Preview unavailable`}</span>
  ) : (
    <canvas
      ref={canvas}
      width={0}
      height={0}
      aria-hidden="true"
      className="max-h-full max-w-full bg-white shadow-sm"
    />
  );
}

function PdfThumbnails(props: {
  document: PDFDocumentProxy;
  current: number;
  onNavigate: (index: number) => void;
}) {
  const gt = useGT();
  const scroll = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 500 });
  const { current } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the thumbnail scroll viewport for bounded canvas virtualization.
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const update = () => setViewport({ top: node.scrollTop, height: node.clientHeight });
    update();
    return observeResize(node, update);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the selected PDF page visible in the independent thumbnail scroller.
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const top = current * THUMBNAIL_ROW_HEIGHT;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (top + THUMBNAIL_ROW_HEIGHT > node.scrollTop + node.clientHeight)
      node.scrollTop = top + THUMBNAIL_ROW_HEIGHT - node.clientHeight;
    setViewport({ top: node.scrollTop, height: node.clientHeight });
  }, [current]);
  const first = Math.max(0, Math.floor(viewport.top / THUMBNAIL_ROW_HEIGHT) - 2);
  const last = Math.min(
    props.document.numPages,
    Math.ceil((viewport.top + viewport.height) / THUMBNAIL_ROW_HEIGHT) + 2,
  );
  return (
    <div
      ref={scroll}
      className="min-h-0 flex-1 overflow-auto overscroll-contain"
      onScroll={(event) =>
        setViewport({
          top: event.currentTarget.scrollTop,
          height: event.currentTarget.clientHeight,
        })
      }
    >
      <div className="relative" style={{ height: props.document.numPages * THUMBNAIL_ROW_HEIGHT }}>
        {Array.from({ length: last - first }, (_, offset) => {
          const index = first + offset;
          return (
            <button
              key={index}
              type="button"
              aria-label={gt`Go to page ${{ number: String(index + 1) }}`}
              aria-current={current === index ? "page" : undefined}
              className="absolute inset-x-0 flex flex-col items-center gap-1 px-3 py-2 text-2xs text-muted-foreground outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-accent aria-[current=page]:text-foreground"
              style={{ top: index * THUMBNAIL_ROW_HEIGHT, height: THUMBNAIL_ROW_HEIGHT }}
              onClick={() => props.onNavigate(index)}
            >
              <span
                className={cn(
                  "flex h-[138px] w-28 items-center justify-center",
                  current === index && "ring-2 ring-ring ring-offset-2 ring-offset-background",
                )}
              >
                <PdfThumbnail document={props.document} index={index} />
              </span>
              <span className="tabular-nums">{index + 1}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PdfOutlineEntry(props: {
  item: OutlineItem;
  onNavigate: (destination: unknown) => void;
  onOpenLink: ((url: string, event: MouseEvent) => void) | undefined;
}) {
  const gt = useGT();
  const { item } = props;
  const [expanded, setExpanded] = useState((item.count ?? 0) >= 0);
  const url = item.url && /^https?:\/\//i.test(item.url) ? item.url : null;
  const rowClass =
    "min-w-0 flex-1 rounded-sm px-1 py-1.5 text-left text-xs leading-snug break-words outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return (
    <li>
      <div className="flex items-start">
        <div className="w-6 shrink-0">
          {item.items.length ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-expanded={expanded}
              aria-label={
                expanded
                  ? gt`Collapse ${{ title: item.title }}`
                  : gt`Expand ${{ title: item.title }}`
              }
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? (
                <ChevronDownIcon className="size-3" />
              ) : (
                <ChevronRightIcon className="size-3" />
              )}
            </Button>
          ) : null}
        </div>
        {url ? (
          <a
            className={rowClass}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (!props.onOpenLink) return;
              event.preventDefault();
              props.onOpenLink(url, event);
            }}
          >
            {item.title}
          </a>
        ) : (
          <button
            type="button"
            className={rowClass}
            disabled={item.dest == null}
            onClick={() => props.onNavigate(item.dest)}
          >
            {item.title}
          </button>
        )}
      </div>
      {expanded && item.items.length ? (
        <ul className="ps-3">
          {item.items.map((child) => (
            <PdfOutlineEntry
              key={child.id}
              item={child}
              onNavigate={props.onNavigate}
              onOpenLink={props.onOpenLink}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function PdfSidebar(props: {
  document: PDFDocumentProxy;
  open: boolean;
  current: number;
  onNavigate: (index: number) => void;
  onNavigateDestination: (destination: unknown) => void;
  onOpenLink?: ((url: string, event: MouseEvent) => void) | undefined;
}) {
  const gt = useGT();
  const id = useId();
  const [mode, setMode] = useState<"contents" | "pages">("contents");
  const [outline, setOutline] = useState<readonly OutlineItem[] | null>(null);
  const [outlineError, setOutlineError] = useState(false);
  const { document: pdf, open } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the PDF.js outline lazily when the navigation pane first opens.
  useEffect(() => {
    if (!open || outline !== null) return;
    let cancelled = false;
    void pdf
      .getOutline()
      .then((items) => {
        if (!cancelled) setOutline(outlineItems(items ?? []));
      })
      .catch(() => {
        if (!cancelled) {
          setOutline([]);
          setOutlineError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pdf, open, outline]);
  if (!open) return null;
  return (
    <aside
      aria-label={gt`PDF navigation`}
      className="flex w-48 max-w-[45%] shrink-0 flex-col overflow-hidden border-e border-border/60 bg-background"
    >
      <div
        role="tablist"
        aria-label={gt`PDF navigation`}
        className="flex shrink-0 border-b border-border/60"
      >
        {(["contents", "pages"] as const).map((tab) => (
          <button
            key={tab}
            id={`${id}-${tab}`}
            role="tab"
            type="button"
            aria-selected={mode === tab}
            aria-controls={`${id}-panel`}
            tabIndex={mode === tab ? 0 : -1}
            className="flex min-w-0 flex-1 items-center justify-center gap-1 border-b-2 border-transparent px-1 py-2 text-2xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-selected:border-primary aria-selected:text-foreground"
            onClick={() => setMode(tab)}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === "Home"
                  ? "contents"
                  : event.key === "End"
                    ? "pages"
                    : tab === "contents"
                      ? "pages"
                      : "contents";
              setMode(next);
              globalThis.document.getElementById(`${id}-${next}`)?.focus();
            }}
          >
            {tab === "contents" ? (
              <ListTreeIcon className="size-3 shrink-0" />
            ) : (
              <PanelsTopLeftIcon className="size-3 shrink-0" />
            )}
            {tab === "contents" ? gt`Contents` : gt`Pages`}
          </button>
        ))}
      </div>
      <div
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${mode}`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {mode === "pages" ? (
          <PdfThumbnails document={pdf} current={props.current} onNavigate={props.onNavigate} />
        ) : outline === null ? (
          <p className="p-3 text-xs text-muted-foreground">
            <T>Loading contents…</T>
          </p>
        ) : outline.length ? (
          <ul className="min-h-0 flex-1 overflow-auto overscroll-contain px-1 py-2">
            {outline.map((item) => (
              <PdfOutlineEntry
                key={item.id}
                item={item}
                onOpenLink={props.onOpenLink}
                onNavigate={props.onNavigateDestination}
              />
            ))}
          </ul>
        ) : (
          <div className="flex flex-col items-start gap-2 p-3 text-xs text-muted-foreground">
            <p>
              {outlineError
                ? gt`Could not load the table of contents.`
                : gt`This PDF has no table of contents.`}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setMode("pages");
                globalThis.document.getElementById(`${id}-pages`)?.focus();
              }}
            >
              <T>Show pages</T>
            </Button>
          </div>
        )}
      </div>
    </aside>
  );
}
