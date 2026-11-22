/**
 * Inline attachments for chat.
 *
 * Uploaded images and PDFs are kept as binary assets in the bundle when the
 * active model accepts image input (see `routes/upload.ts`). Before each LLM
 * call, this module turns the attachment paths mentioned in user messages into
 * `image_url` content parts, so the model reads the document natively instead
 * of relying on a harness-generated OCR transcription. PDFs are rendered to
 * one PNG per page (see `pdf-render.ts`) — page images preserve columns and
 * table layout that the text layer flattens.
 *
 * Embedding is re-evaluated every turn from the message text, so a reloaded
 * chat (persisted as text only) or a resumed turn still gets the images.
 * Budgets bound the cost: the newest attachments win, older ones are replaced
 * by a short note telling the model to call `view_image`.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ChatContentPart, ChatMessage } from './llm.js';
import type { ChatLogger } from './logger.js';
import { resolveBundlePath } from '../bundles.js';
import { imageMimeFromExt } from './vision-ocr.js';
import { imageDataUrl, prepareImageForModel } from './image-tools.js';
import { renderPdfPages } from './pdf-render.js';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|bmp|webp)$/i;
const PDF_EXT_RE = /\.pdf$/i;

/** Default embedding budgets (per LLM call). */
export const DEFAULT_MAX_IMAGES = 20;
export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES = 10;

/**
 * Extract bundle-relative image/PDF paths mentioned in a message.
 *
 * Two forms are recognised:
 *  - the upload note's arrow (`📎 Attached: name → uploads/file.png`)
 *  - any `uploads/…` path with an image/PDF extension (covers duplicate
 *    notes and users referring to a file by path).
 */
export function extractAttachmentPaths(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined): void => {
    if (!raw) return;
    const p = raw.trim().replace(/[.,;:!?]+$/, '');
    if (!p || p.length > 300 || p.includes('..')) return;
    if (!IMAGE_EXT_RE.test(p) && !PDF_EXT_RE.test(p)) return;
    const normalized = p.replace(/^\.?\//, '');
    if (seen.has(normalized)) return;
    seen.add(normalized);
    found.push(normalized);
  };

  // Arrow form on 📎 lines. The last arrow is the path (the label may contain
  // arrows of its own in theory).
  for (const line of text.split('\n')) {
    if (!line.includes('📎')) continue;
    const matches = [...line.matchAll(/→\s*([^\s()<>"']+)/g)];
    if (matches.length > 0) add(matches[matches.length - 1][1]);
    // Duplicate note: `… already in this bundle at uploads/file.png`.
    const at = line.match(/\bat\s+([^\s()<>"']+\.(?:png|jpe?g|gif|bmp|webp|pdf))\b/i);
    if (at) add(at[1]);
  }

  // Bare `uploads/…` paths anywhere in the message.
  for (const m of text.matchAll(/\b(uploads\/[^\s()<>"']+\.(?:png|jpe?g|gif|bmp|webp|pdf))\b/gi)) {
    add(m[1]);
  }

  return found;
}

export interface LoadAttachmentOptions {
  /** Page selection for PDFs ("1-3,5"); ignored for images. */
  pages?: string;
  /** Hard cap on rendered PDF pages (default 10). */
  maxPdfPages?: number;
  /** Render DPI (default 150). */
  dpi?: number;
}

export interface LoadedAttachmentPage {
  /** 1-based page number for PDFs; undefined for single images. */
  page?: number;
  buffer: Buffer;
  mime: string;
}

export interface LoadedAttachment {
  path: string;
  kind: 'image' | 'pdf';
  pages: LoadedAttachmentPage[];
  /** Total PDF page count (undefined for images). */
  totalPages?: number;
  /** True when the PDF has more pages than were loaded. */
  truncated?: boolean;
}

/**
 * Load an image or PDF from the bundle as model-ready page images.
 * Paths are confined to the bundle root; size/downscaling is handled here and
 * in `image-tools.ts`.
 */
export async function loadAttachment(
  bundlePath: string,
  relPath: string,
  opts: LoadAttachmentOptions = {},
): Promise<LoadedAttachment> {
  const abs = resolveBundlePath(bundlePath, relPath);
  const stat = await fs.stat(abs);
  if (!stat.isFile()) throw new Error(`Not a file: ${relPath}`);
  const ext = path.extname(relPath).toLowerCase();

  if (PDF_EXT_RE.test(ext)) {
    const buffer = await fs.readFile(abs);
    const rendered = await renderPdfPages(buffer, {
      pages: opts.pages,
      maxPages: opts.maxPdfPages ?? DEFAULT_MAX_PDF_PAGES,
      dpi: opts.dpi ?? 150,
    });
    return {
      path: relPath,
      kind: 'pdf',
      pages: rendered.pages.map((p) => ({ page: p.page, buffer: p.buffer, mime: p.mime })),
      totalPages: rendered.totalPages,
      truncated: rendered.truncated,
    };
  }

  const mime = imageMimeFromExt(ext);
  if (!mime) throw new Error(`Unsupported attachment type: ${relPath}`);
  const raw = await fs.readFile(abs);
  const prepared = await prepareImageForModel(raw, mime);
  return {
    path: relPath,
    kind: 'image',
    pages: [{ buffer: prepared.buffer, mime: prepared.mime }],
  };
}

export interface EmbedAttachmentsOptions {
  /** Only embed when the active model accepts image input. */
  enabled: boolean;
  maxImages?: number;
  maxBytes?: number;
  maxPdfPages?: number;
  dpi?: number;
  log?: ChatLogger;
}

/** Text content of a message, whether plain or already parts. */
function messageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

/**
 * Replace plain-text user messages with multimodal parts wherever they refer
 * to image/PDF attachments. Returns a new array; the input is not mutated.
 *
 * Messages are walked newest-first so the most recent attachments consume the
 * budget. A valid attachment that is not embedded (budget or failure) leaves a
 * note in its message so the model knows to call `view_image` / `extract_text`.
 */
export async function embedAttachments(
  bundlePath: string,
  messages: ChatMessage[],
  opts: EmbedAttachmentsOptions,
): Promise<ChatMessage[]> {
  if (!opts.enabled || messages.length === 0) return messages;

  const maxImages = opts.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxPdfPages = opts.maxPdfPages ?? DEFAULT_MAX_PDF_PAGES;

  const extras = new Map<number, ChatContentPart[]>();
  const notes = new Map<number, string[]>();
  const handled = new Set<string>();
  let imageCount = 0;
  let byteCount = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    const text = messageText(message);
    if (!text) continue;

    const refs = extractAttachmentPaths(text);
    for (const ref of refs) {
      if (handled.has(ref)) continue;
      handled.add(ref);

      if (imageCount >= maxImages || byteCount >= maxBytes) {
        const list = notes.get(i) ?? [];
        list.push(ref);
        notes.set(i, list);
        continue;
      }

      try {
        const attachment = await loadAttachment(bundlePath, ref, {
          maxPdfPages,
          dpi: opts.dpi,
        });
        const parts: ChatContentPart[] = [];
        for (const page of attachment.pages) {
          if (imageCount >= maxImages || byteCount + page.buffer.length > maxBytes) {
            const list = notes.get(i) ?? [];
            if (attachment.kind === 'pdf') {
              list.push(`${ref} (later pages — use view_image with the page number)`);
            } else {
              list.push(ref);
            }
            notes.set(i, list);
            break;
          }
          if (page.page !== undefined) {
            parts.push({ type: 'text', text: `[${ref} — page ${page.page}]` });
          }
          parts.push({
            type: 'image_url',
            image_url: { url: imageDataUrl(page.buffer, page.mime) },
          });
          imageCount += 1;
          byteCount += page.buffer.length;
        }
        if (parts.length > 0) extras.set(i, parts);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        opts.log?.warn(`Attachment embed failed for ${ref}: ${reason}`);
        const list = notes.get(i) ?? [];
        list.push(`${ref} (${reason})`);
        notes.set(i, list);
      }
    }
  }

  if (extras.size === 0 && notes.size === 0) return messages;

  return messages.map((message, i) => {
    const extra = extras.get(i);
    const omitted = notes.get(i);
    if (!extra && !omitted) return message;

    let text = messageText(message);
    if (omitted && omitted.length > 0) {
      text +=
        '\n\n[Not embedded inline: ' +
        omitted.join('; ') +
        '. Use view_image(path[, pages]) to see it, or extract_text(path) for its text.]';
    }

    if (!extra || extra.length === 0) {
      // No images for this message — keep it text-only but carry the note.
      return { ...message, content: text };
    }
    return { ...message, content: [{ type: 'text', text }, ...extra] };
  });
}
