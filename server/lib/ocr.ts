/**
 * On-demand document OCR.
 *
 * This is the *model-initiated* counterpart to multimodal embedding: the
 * harness embeds images/PDF pages directly when the active model can see
 * them, and this module only runs when the model explicitly asks for text
 * (the `extract_text` tool) — e.g. to turn a photo into a markdown file.
 *
 * Method order for images: multimodal transcription (`visionExtractText`)
 * when the model accepts image input, then local tesseract.js. PDFs first use
 * their text layer; callers use {@link ocrPdfPages} when the layer is empty
 * or a page needs OCR.
 */

import type { ChatLogger } from './logger.js';
import { visionExtractText } from './vision-ocr.js';
import { renderPdfPages } from './pdf-render.js';

export type OcrMethod = 'vision' | 'tesseract';

export interface OcrResult {
  text: string;
  method: OcrMethod;
}

export interface OcrOptions {
  /**
   * Try multimodal transcription first (the model accepts images). Falls back
   * to tesseract silently on any failure.
   */
  preferVision?: boolean;
  log?: ChatLogger;
}

/** Local tesseract.js OCR (English + Simplified + Traditional Chinese). */
export async function tesseractExtractText(buffer: Buffer): Promise<string | null> {
  try {
    const { createWorker } = await import('tesseract.js');
    const worker = await createWorker(['eng', 'chi_sim', 'chi_tra']);
    try {
      const { data } = await worker.recognize(buffer);
      return data.text.trim();
    } finally {
      await worker.terminate().catch(() => {});
    }
  } catch {
    return null;
  }
}

/** OCR one image, vision-first when requested and available. */
export async function ocrImage(
  buffer: Buffer,
  mime: string,
  opts: OcrOptions = {},
): Promise<OcrResult | null> {
  if (opts.preferVision) {
    const vision = (await visionExtractText(buffer, mime, {
      thinking: 'off',
      log: opts.log,
    }))?.trim();
    if (vision) return { text: vision, method: 'vision' };
  }
  const text = (await tesseractExtractText(buffer))?.trim();
  return text ? { text, method: 'tesseract' } : null;
}

export interface OcrPdfOptions extends OcrOptions {
  /** Page selection: "1-3,5" (default: first `maxPages`). */
  pages?: string;
  /** Hard cap on rendered/OCR'd pages (default 10). */
  maxPages?: number;
  /** Render DPI (default 150). */
  dpi?: number;
}

export interface OcrPdfResult extends OcrResult {
  /** Total pages in the source PDF. */
  totalPages: number;
  /** Pages that actually contributed text, ascending. */
  pages: number[];
  /** True when not every page was processed. */
  truncated: boolean;
}

/**
 * OCR rendered PDF pages. Used as the fallback when a PDF has no usable text
 * layer (scans) and by the `extract_text` tool.
 */
export async function ocrPdfPages(
  buffer: Buffer,
  opts: OcrPdfOptions = {},
): Promise<OcrPdfResult | null> {
  const rendered = await renderPdfPages(buffer, {
    pages: opts.pages,
    maxPages: opts.maxPages ?? 10,
    dpi: opts.dpi ?? 150,
  });

  const chunks: string[] = [];
  const usedPages: number[] = [];
  let sawVision = false;

  for (const page of rendered.pages) {
    const result = await ocrImage(page.buffer, page.mime, {
      preferVision: opts.preferVision,
      log: opts.log,
    });
    if (!result?.text.trim()) continue;
    usedPages.push(page.page);
    if (result.method === 'vision') sawVision = true;
    chunks.push(`## Page ${page.page}\n\n${result.text.trim()}`);
  }

  if (chunks.length === 0) return null;
  return {
    text: chunks.join('\n\n'),
    method: sawVision ? 'vision' : 'tesseract',
    totalPages: rendered.totalPages,
    pages: usedPages,
    truncated: usedPages.length < rendered.totalPages,
  };
}
