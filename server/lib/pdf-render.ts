/**
 * PDF page rendering for multimodal models.
 *
 * Multimodal models read a rendered page image far more reliably than the
 * linearised text layer of a PDF — especially for column-based layouts
 * (invoices, estimates, bank statements) where the text layer loses the
 * row/column association. This module turns selected pages into PNG images.
 *
 * Rendering uses the system `pdftoppm` binary (poppler-utils), which is fast
 * and handles real-world PDFs well. Page *counts* come from `unpdf` (pure JS),
 * so a missing poppler install still lets callers fall back to text extraction
 * with a clear error ({@link PdfRenderUnavailableError}).
 *
 * External runtime dependency: `pdftoppm` (Debian/Ubuntu: `poppler-utils`).
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Raised when `pdftoppm` is not installed — callers fall back to text. */
export class PdfRenderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfRenderUnavailableError';
  }
}

export interface RenderedPdfPage {
  /** 1-based page number. */
  page: number;
  /** PNG bytes. */
  buffer: Buffer;
  mime: string;
}

export interface RenderedPdf {
  /** Rendered pages, in ascending order. */
  pages: RenderedPdfPage[];
  /** Page count of the source PDF. */
  totalPages: number;
  /** True when the page range skipped pages (explicit spec or the cap). */
  truncated: boolean;
}

export interface RenderPdfOptions {
  /** Page selection: "1-3,5" (default: first `maxPages` pages). */
  pages?: string;
  /** Hard cap on the number of pages rendered (default 10). */
  maxPages?: number;
  /** Render resolution in DPI (default 150 — readable, moderate size). */
  dpi?: number;
}

/** Number of pages in a PDF (pure JS, no external binary). */
export async function pdfPageCount(buffer: Buffer): Promise<number> {
  const { getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  return pdf.numPages;
}

/**
 * Parse a human page spec ("1-3,5") into a sorted, unique, clamped list.
 * Invalid segments are ignored. The result is always capped at `maxPages`;
 * an empty/absent spec selects the first `maxPages` pages.
 */
export function parsePageSpec(
  spec: string | undefined,
  totalPages: number,
  maxPages = 10,
): number[] {
  const total = Math.max(0, Math.floor(totalPages));
  const cap = Math.max(0, Math.min(total, Math.floor(maxPages)));
  if (cap === 0) return [];
  if (!spec || !spec.trim()) {
    return Array.from({ length: cap }, (_, i) => i + 1);
  }

  const pages = new Set<number>();
  for (const segment of spec.split(',')) {
    const m = segment.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) continue;
    const a = parseInt(m[1], 10);
    const b = m[2] ? parseInt(m[2], 10) : a;
    const lo = Math.max(1, Math.min(a, b));
    const hi = Math.min(total, Math.max(a, b));
    for (let p = lo; p <= hi && pages.size < cap; p++) pages.add(p);
    if (pages.size >= cap) break;
  }
  return pages.size > 0 ? [...pages].sort((x, y) => x - y) : parsePageSpec(undefined, total, cap);
}

/**
 * Render selected PDF pages to PNG using `pdftoppm`. Each page is rendered in
 * its own invocation (`-singlefile`) so a page list like "2,5,9" is simple and
 * the output names are deterministic.
 *
 * @throws PdfRenderUnavailableError when poppler-utils is missing.
 */
export async function renderPdfPages(
  buffer: Buffer,
  opts: RenderPdfOptions = {},
): Promise<RenderedPdf> {
  const totalPages = await pdfPageCount(buffer);
  const maxPages = opts.maxPages ?? 10;
  const pages = parsePageSpec(opts.pages, totalPages, maxPages);
  if (pages.length === 0) {
    return { pages: [], totalPages, truncated: false };
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notebook-pdf-'));
  const pdfPath = path.join(dir, 'source.pdf');
  const dpi = Math.max(72, Math.min(opts.dpi ?? 150, 300));
  const rendered: RenderedPdfPage[] = [];

  try {
    await fs.writeFile(pdfPath, buffer);
    for (const page of pages) {
      const prefix = path.join(dir, `page-${page}`);
      try {
        await execFileAsync(
          'pdftoppm',
          [
            '-png',
            '-r', String(dpi),
            '-f', String(page),
            '-l', String(page),
            '-singlefile',
            pdfPath,
            prefix,
          ],
          { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new PdfRenderUnavailableError(
            'pdftoppm is not installed (install poppler-utils) — cannot render PDF pages to images',
          );
        }
        throw err;
      }
      rendered.push({
        page,
        buffer: await fs.readFile(`${prefix}.png`),
        mime: 'image/png',
      });
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  return { pages: rendered, totalPages, truncated: rendered.length < totalPages };
}
