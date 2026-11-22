/**
 * Document upload route: receives a file via multipart/form-data, hashes it
 * for dedup, and stores it in `{bundlePath}/uploads/`.
 *
 * Two storage modes:
 *
 *  - **embed** (images/PDFs when the active model accepts image input) —
 *    the original file is kept as a binary asset (`uploads/<slug>-<hash>.png`
 *    or `.pdf`). It is NOT transcribed by the harness: the chat route embeds
 *    it inline (PDF pages as images) and the model decides whether it wants
 *    text (via the `extract_text` tool) or to turn it into markdown.
 *  - **extract** (everything else, and all files for non-vision models) —
 *    the content is converted to markdown and written to `uploads/<slug>.md`.
 *    Images use local tesseract OCR; scanned PDFs (no text layer) fall back to
 *    OCR of rendered pages.
 *
 * The extracted markdown includes YAML frontmatter with provenance metadata
 * (source name, SHA-256 hash, type, upload date, page/char count, extraction
 * method). Dedup is by hash: assets carry a hash suffix in the filename,
 * markdown files carry it in frontmatter.
 */
import { Router } from 'express';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import matter from 'gray-matter';
import { getBundle } from '../bundles.js';
import { resolveBundlePath } from '../bundles.js';
import { requireFull } from '../auth.js';
import { extractDocument } from '../lib/doc-extract.js';
import { chatCompletion, modelSupportsImageInput } from '../lib/llm.js';
import { imageMimeFromExt } from '../lib/vision-ocr.js';
import { pdfPageCount } from '../lib/pdf-render.js';
import { ocrPdfPages } from '../lib/ocr.js';
import { chatLogger, newTraceId, type ChatLogger } from '../lib/logger.js';

const UPLOAD_DIR = 'uploads';
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
const ASSET_HASH_CHARS = 10;
const OCR_PDF_MAX_PAGES = 10;

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
});

export type UploadKind = 'image' | 'pdf' | 'document';

// ---------------------------------------------------------------------------
// Pure helpers (exported for testing)
// ---------------------------------------------------------------------------

/** Compute SHA-256 hex digest of a buffer. */
export function sha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** Generate a filesystem-safe slug from a filename, preserving Unicode chars.
 *  Replaces path separators and control chars, collapses runs of non-word
 *  chars (excluding CJK and letters) into a single dash. */
export function slugifyFilename(filename: string): string {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  return base
    .replace(/[/\\:*?"<>|]+/g, '-')   // path-unsafe chars → dash
    // eslint-disable-next-line no-control-regex -- stripping control chars is the point
    .replace(/[\x00-\x1f]+/g, '')
    .replace(/\s+/g, '-')             // whitespace → dash
    .replace(/-+/g, '-')              // collapse runs of dashes
    .replace(/^-+|-+$/g, '')          // trim leading/trailing dashes
    || 'untitled';
}

/** True for file extensions stored verbatim as chat-embeddable assets. */
function isAssetExt(ext: string): boolean {
  const e = ext.toLowerCase();
  return e === '.pdf' || imageMimeFromExt(e) !== null;
}

/** Asset filename: `<slug>-<hash suffix><ext>` (hash suffix enables dedup). */
function assetName(slug: string, hash: string, ext: string): string {
  return `${slug}-${hash.slice(0, ASSET_HASH_CHARS)}${ext}`;
}

export interface DuplicateInfo {
  filename: string;
  source: string;
  chars: number;
  pages?: number;
  ocr?: 'vision' | 'tesseract';
  kind: UploadKind;
  embedded?: boolean;
}

/**
 * Scan `uploads/` for a previously stored file with the same content hash.
 *
 * - `mode: 'extract'` looks at `.md` frontmatter (the extracted-text pipeline).
 * - `mode: 'embed'` looks at raw assets whose filename carries the hash suffix.
 *
 * Cross-mode files are deliberately ignored: an existing markdown extraction
 * cannot serve a vision model, and a raw asset cannot serve a text-only one.
 */
export async function findDuplicate(
  uploadsDir: string,
  hash: string,
  mode: 'extract' | 'embed' = 'extract',
): Promise<DuplicateInfo | null> {
  let files: string[];
  try {
    files = await fs.readdir(uploadsDir);
  } catch {
    return null; // Directory doesn't exist yet — no duplicates possible.
  }

  const fullHash = `sha256:${hash}`;
  for (const file of files) {
    if (mode === 'extract') {
      if (!file.endsWith('.md')) continue;
      try {
        const raw = await fs.readFile(path.join(uploadsDir, file), 'utf8');
        const parsed = matter(raw);
        if (parsed.data.hash === fullHash) {
          const ocr = parsed.data.ocr;
          return {
            filename: file,
            source: String(parsed.data.source ?? file),
            chars: Number(parsed.data.chars ?? 0),
            pages: typeof parsed.data.pages === 'number' ? parsed.data.pages : undefined,
            ocr: ocr === 'vision' || ocr === 'tesseract' ? ocr : undefined,
            kind: 'document',
          };
        }
      } catch {
        // Skip unparseable files.
      }
      continue;
    }

    // Embed mode — match the hash suffix in the filename.
    if (!file.includes(`-${hash.slice(0, ASSET_HASH_CHARS)}.`)) continue;
    const ext = path.extname(file).toLowerCase();
    if (!isAssetExt(ext)) continue;
    return {
      filename: file,
      source: file,
      chars: 0,
      kind: ext === '.pdf' ? 'pdf' : 'image',
      embedded: true,
    };
  }
  return null;
}

/** Resolve a unique filename if `{prefix}{ext}` already exists (-2, -3, …). */
async function uniqueName(uploadsDir: string, stem: string, ext: string): Promise<string> {
  const candidate = `${stem}${ext}`;
  try {
    await fs.access(path.join(uploadsDir, candidate));
  } catch {
    return candidate; // Doesn't exist — use it.
  }
  let n = 2;
  while (true) {
    const name = `${stem}-${n}${ext}`;
    try {
      await fs.access(path.join(uploadsDir, name));
      n++;
    } catch {
      return name;
    }
  }
}

// ---------------------------------------------------------------------------
// Content-based naming (LLM)
// ---------------------------------------------------------------------------

/** Sanitize an LLM-proposed slug into a safe kebab-case filename stem. */
export function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
      .replace(/\.md(?=[^a-z0-9]|$)/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

/**
 * Ask the LLM for a descriptive English kebab-case slug for an uploaded
 * document, based on its content (and original filename for identifiers).
 * Works for any document type — the model translates/abstracts the topic.
 * Returns null on any failure (caller falls back to the original filename).
 */
export async function llmContentSlug(
  filename: string,
  text: string,
  log?: ChatLogger,
  thinking?: 'off',
): Promise<string | null> {
  const system = [
    'You name uploaded documents for a knowledge base.',
    'Given a document, reply with ONLY a filename stem: 2-5 lowercase English words',
    'in kebab-case describing the document\u2019s subject/type.',
    'Rules:',
    '- Translate non-English topics to concise English (e.g. 學生會費 → student-union-fees).',
    '- If the original filename or content contains a meaningful identifier (invoice/bill',
    '  number, receipt number, ID, date), keep it as the final dash-separated segment.',
    '- Do NOT include the file extension, quotes, or any explanation — just the slug.',
    'Example: rpt101-9815819154900256.pdf about 學生會費 → student-union-fees-9815819154900256',
  ].join('\n');

  const user = [
    `Filename: ${filename}`,
    '',
    'Document content (truncated):',
    text.slice(0, 1500),
  ].join('\n');

  try {
    const t0 = Date.now();
    const result = await chatCompletion(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      undefined,
      {
        ...(thinking ? { thinking } : {}),
        log,
      },
    );
    const slug = sanitizeSlug(result.content);
    if (!slug) return null;
    log?.info(`Upload naming: "${filename}" → "${slug}" (${Date.now() - t0}ms)`);
    return slug;
  } catch (err) {
    log?.warn(`Upload naming: LLM failed for "${filename}" — using original filename (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
}

export interface UploadResult {
  /** Bundle-relative path of the stored file (markdown extraction or raw asset). */
  path: string;
  sourceName: string;
  duplicate: boolean;
  hash: string;
  /** What the file is. */
  kind: UploadKind;
  /**
   * True when the raw file was kept for inline embedding (the model accepts
   * image input) instead of being transcribed to markdown.
   */
  embedded?: boolean;
  chars: number;
  pages?: number;
  /** How image text was extracted ('vision' | 'tesseract') — absent for non-images. */
  ocr?: 'vision' | 'tesseract';
}

export interface ProcessUploadOptions {
  log?: ChatLogger;
  /** Inherit the bundle's thinking setting for the LLM naming pass. */
  thinking?: 'off';
  /**
   * The active model accepts image input. Images/PDFs are then stored as raw
   * assets for inline chat embedding instead of being transcribed here.
   */
  multimodal?: boolean;
}

/**
 * Core upload processing: hash → dedup → (embed | extract) → write.
 * Exported for testing (bypasses the HTTP layer).
 */
export async function processUpload(
  buffer: Buffer,
  filename: string,
  uploadsDir: string,
  opts: ProcessUploadOptions = {},
): Promise<UploadResult> {
  const hash = sha256(buffer);
  const ext = path.extname(filename).toLowerCase();
  const isImage = imageMimeFromExt(ext) !== null;
  const isPdf = ext === '.pdf';
  const embed = opts.multimodal === true && (isImage || isPdf);

  // Dedup check (same content, same storage mode).
  const existing = await findDuplicate(uploadsDir, hash, embed ? 'embed' : 'extract');
  if (existing) {
    return {
      path: `${UPLOAD_DIR}/${existing.filename}`,
      // Use the current upload's filename, not the stale stored one.
      sourceName: filename,
      duplicate: true,
      hash,
      kind: existing.kind,
      embedded: existing.embedded,
      chars: existing.chars,
      pages: existing.pages,
      ocr: existing.ocr,
    };
  }

  // Ensure uploads directory exists.
  await fs.mkdir(uploadsDir, { recursive: true });

  if (embed) {
    const slug = slugifyFilename(filename);
    const finalName = await uniqueAssetFilename(uploadsDir, slug, hash, ext);
    await fs.writeFile(path.join(uploadsDir, finalName), buffer);

    let pages: number | undefined;
    if (isPdf) {
      try {
        pages = await pdfPageCount(buffer);
      } catch (err) {
        opts.log?.warn(`Upload: could not read PDF page count for "${filename}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    opts.log?.info(
      `Upload (embedded): "${filename}" → ${UPLOAD_DIR}/${finalName}` +
      (pages ? ` (${pages} pages)` : ''),
    );
    return {
      path: `${UPLOAD_DIR}/${finalName}`,
      sourceName: filename,
      duplicate: false,
      hash,
      kind: isPdf ? 'pdf' : 'image',
      embedded: true,
      chars: 0,
      pages,
    };
  }

  // --- Extraction path ----------------------------------------------------
  const extracted = await extractDocument(buffer, filename);
  let text = extracted.text;
  let ocr = extracted.meta.ocr;

  // Scanned PDFs have an empty text layer — OCR the rendered pages instead of
  // storing a useless empty markdown file.
  if (isPdf && !text.trim()) {
    try {
      const result = await ocrPdfPages(buffer, {
        maxPages: OCR_PDF_MAX_PAGES,
        preferVision: false,
        log: opts.log,
      });
      if (result?.text.trim()) {
        text = result.text;
        ocr = result.method;
        opts.log?.info(
          `Upload: PDF "${filename}" had no text layer — OCR'd ${result.pages.length}/${result.totalPages} page(s)`,
        );
      }
    } catch (err) {
      opts.log?.warn(
        `Upload: PDF OCR fallback failed for "${filename}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Prefer an LLM-generated, content-descriptive English slug; fall back to
  // the slugified original filename if the LLM is unavailable.
  const fallbackSlug = slugifyFilename(filename);
  const llmSlug = await llmContentSlug(filename, text, opts.log, opts.thinking);
  const name = await uniqueName(uploadsDir, llmSlug ?? fallbackSlug, '.md');
  const outPath = path.join(uploadsDir, name);

  const frontmatter: Record<string, unknown> = {
    source: filename,
    source_type: extracted.type,
    hash: `sha256:${hash}`,
    uploaded: new Date().toISOString(),
    chars: text.length,
  };
  if (extracted.meta.pages !== undefined) {
    frontmatter.pages = extracted.meta.pages;
  }
  if (ocr) {
    frontmatter.ocr = ocr;
  }
  if (extracted.meta.unsupported && !text.trim()) {
    frontmatter.unsupported = true;
  }

  const content = matter.stringify(text || '(No text content extracted)', frontmatter);
  await fs.writeFile(outPath, content, 'utf8');

  return {
    path: `${UPLOAD_DIR}/${name}`,
    sourceName: filename,
    duplicate: false,
    hash,
    kind: isImage ? 'image' : isPdf ? 'pdf' : 'document',
    embedded: false,
    chars: text.length,
    pages: extracted.meta.pages,
    ocr,
  };
}

/** Unique `<slug>-<hash><ext>` asset filename (suffix -2, -3 on collision). */
async function uniqueAssetFilename(
  uploadsDir: string,
  slug: string,
  hash: string,
  ext: string,
): Promise<string> {
  const stem = assetName(slug, hash, ext);
  try {
    await fs.access(path.join(uploadsDir, stem));
  } catch {
    return stem;
  }
  let n = 2;
  const base = stem.slice(0, -ext.length);
  while (true) {
    const name = `${base}-${n}${ext}`;
    try {
      await fs.access(path.join(uploadsDir, name));
      n++;
    } catch {
      return name;
    }
  }
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

router.post('/:bundleId/upload', requireFull, upload.single('file'), async (req, res, next) => {
  const log = chatLogger(newTraceId());
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided. Use multipart/form-data with a "file" field.' });
    }

    const bundle = await getBundle(req.params.bundleId as string);
    if (!bundle) {
      return res.status(404).json({ error: 'Bundle not found' });
    }

    const uploadsDir = resolveBundlePath(bundle.path, UPLOAD_DIR);
    // Multer decodes filenames as latin1; re-encode to UTF-8 so CJK/Unicode
    // filenames are preserved.
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const multimodal = await modelSupportsImageInput();
    const result = await processUpload(
      req.file.buffer,
      originalName,
      uploadsDir,
      {
        log,
        // Inherit the bundle's thinking setting for the naming pass.
        thinking: bundle.thinking === 'on' ? undefined : 'off',
        multimodal,
      },
    );

    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
