/**
 * Image helpers for multimodal chat.
 *
 * Models accept inline images as base64 `data:` URLs. Phone photos can be
 * several megabytes, which inflates by ~33% in base64 and can blow request
 * limits (and the context window of every following turn). Large images are
 * therefore downscaled with GraphicsMagick (`gm`, present on the host) before
 * embedding. If `gm` is unavailable the original is kept when it is still
 * within a hard cap; otherwise the caller reports a clear error.
 *
 * External runtime dependency (optional): `gm` (GraphicsMagick).
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Images up to this size are embedded unchanged. */
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
/** Hard ceiling when downscaling is unavailable. */
const HARD_MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/** Longest edge after downscaling. */
const MAX_IMAGE_DIMENSION = 2048;

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/webp': '.webp',
};

export interface PreparedImage {
  buffer: Buffer;
  mime: string;
  /** True when the bytes were re-encoded/resized. */
  resized: boolean;
}

/**
 * Return an image ready for inline embedding, downscaling it with
 * GraphicsMagick when it exceeds {@link MAX_INLINE_IMAGE_BYTES}.
 */
export async function prepareImageForModel(
  buffer: Buffer,
  mime: string,
): Promise<PreparedImage> {
  if (buffer.length <= MAX_INLINE_IMAGE_BYTES) {
    return { buffer, mime, resized: false };
  }

  const inExt = EXT_BY_MIME[mime];
  if (!inExt) {
    // Unknown image format — let the API decide; only refuse absurd sizes.
    if (buffer.length <= HARD_MAX_IMAGE_BYTES) return { buffer, mime, resized: false };
    throw new Error(
      `Image is too large to embed (${formatMb(buffer.length)}) and its format (${mime}) cannot be downscaled`,
    );
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notebook-image-'));
  const inPath = path.join(dir, `input${inExt}`);
  const outPath = path.join(dir, 'output.jpg');
  try {
    await fs.writeFile(inPath, buffer);
    await execFileAsync(
      'gm',
      [
        'convert',
        inPath,
        '-resize', `${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION}>`,
        '-quality', '84',
        outPath,
      ],
      { timeout: 30_000, maxBuffer: 1024 * 1024 },
    );
    const resized = await fs.readFile(outPath);
    if (resized.length > 0 && resized.length < buffer.length) {
      return { buffer: resized, mime: 'image/jpeg', resized: true };
    }
  } catch {
    // GraphicsMagick unavailable or failed — fall back to the original if it
    // is still within the hard cap.
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  if (buffer.length <= HARD_MAX_IMAGE_BYTES) {
    return { buffer, mime, resized: false };
  }
  throw new Error(
    `Image is too large to embed (${formatMb(buffer.length)}) and could not be downscaled ` +
    '(is GraphicsMagick "gm" installed?)',
  );
}

/** Inline `data:` URL for an image part. */
export function imageDataUrl(buffer: Buffer, mime: string): string {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
