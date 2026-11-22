import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatContentPart, ChatMessage } from './llm.js';
import { embedAttachments, extractAttachmentPaths } from './attachments.js';

// Rendering a real PDF needs poppler; the attachment layer only cares that
// pages come back as images, so stub the renderer here.
vi.mock('./pdf-render.js', () => ({
  renderPdfPages: vi.fn(async () => ({
    pages: [{ page: 1, buffer: Buffer.from('PDF-PAGE-BYTES'), mime: 'image/png' }],
    totalPages: 1,
    truncated: false,
  })),
}));

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('extractAttachmentPaths', () => {
  it('reads the arrow form from upload notes', () => {
    expect(
      extractAttachmentPaths('📎 Attached: scan.jpg → uploads/scan-abc123.jpg (image, embedded in this message)'),
    ).toEqual(['uploads/scan-abc123.jpg']);
  });

  it('reads the duplicate-note form', () => {
    expect(
      extractAttachmentPaths(
        '📎 Duplicate upload: "scan.jpg" is already in this bundle at uploads/scan-abc123.jpg (embedded in this message, not re-imported).',
      ),
    ).toEqual(['uploads/scan-abc123.jpg']);
  });

  it('finds bare uploads/ paths and only keeps image/PDF extensions', () => {
    expect(
      extractAttachmentPaths('What does uploads/page.png show? Also read uploads/notes.md.'),
    ).toEqual(['uploads/page.png']);
  });

  it('dedupes repeated paths and strips trailing punctuation', () => {
    expect(
      extractAttachmentPaths(
        'See uploads/estimate.PDF, again uploads/estimate.PDF. And uploads/receipt.jpeg?',
      ),
    ).toEqual(['uploads/estimate.PDF', 'uploads/receipt.jpeg']);
  });

  it('ignores path traversal attempts', () => {
    expect(extractAttachmentPaths('📎 Attached: x → ../../etc/x.png')).toEqual([]);
  });
});

describe('embedAttachments', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notebook-attachments-test-'));
    await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
    await fs.writeFile(path.join(dir, 'uploads', 'scan.png'), TINY_PNG);
    await fs.writeFile(path.join(dir, 'uploads', 'other.png'), TINY_PNG);
    await fs.writeFile(path.join(dir, 'uploads', 'estimate.pdf'), Buffer.from('%PDF-fake'));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns messages untouched when disabled', async () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: '📎 Attached: scan.png → uploads/scan.png' },
    ];
    const out = await embedAttachments(dir, messages, { enabled: false });
    expect(out).toBe(messages);
  });

  it('replaces the user text with a text part plus inline image', async () => {
    const text = '📎 Attached: scan.png → uploads/scan.png (image, embedded in this message)\n\nDescribe it.';
    const out = await embedAttachments(dir, [{ role: 'user', content: text }], {
      enabled: true,
    });
    const content = out[0].content as ChatContentPart[];
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]).toEqual({ type: 'text', text });
    expect(content[1]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${TINY_PNG.toString('base64')}` },
    });
  });

  it('embeds PDF pages with page labels', async () => {
    const text = '📎 Attached: estimate.pdf → uploads/estimate.pdf (PDF, 1 page rendered as images, embedded in this message)';
    const out = await embedAttachments(dir, [{ role: 'user', content: text }], {
      enabled: true,
    });
    const content = out[0].content as ChatContentPart[];
    expect(content).toEqual([
      { type: 'text', text },
      { type: 'text', text: '[uploads/estimate.pdf — page 1]' },
      {
        type: 'image_url',
        image_url: {
          url: `data:image/png;base64,${Buffer.from('PDF-PAGE-BYTES').toString('base64')}`,
        },
      },
    ]);
  });

  it('adds a note instead of failing when an attachment is missing', async () => {
    const out = await embedAttachments(
      dir,
      [{ role: 'user', content: '📎 Attached: gone.png → uploads/gone.png' }],
      { enabled: true },
    );
    expect(typeof out[0].content).toBe('string');
    expect(out[0].content as string).toContain('Not embedded inline: uploads/gone.png');
    expect(out[0].content as string).toContain('view_image');
  });

  it('gives the budget to the newest attachment', async () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: '📎 Attached: other.png → uploads/other.png' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: '📎 Attached: scan.png → uploads/scan.png' },
    ];
    const out = await embedAttachments(dir, messages, { enabled: true, maxImages: 1 });

    // Newest message carries the image.
    expect(Array.isArray(out[2].content)).toBe(true);
    // The out-of-budget one gets an explicit note with the recovery tools.
    expect(out[0].content as string).toContain('Not embedded inline: uploads/other.png');
    expect(out[0].content as string).toContain('view_image');
  });

  it('never embeds the same path twice across history', async () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: '📎 Attached: scan.png → uploads/scan.png' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'look at uploads/scan.png again' },
    ];
    const out = await embedAttachments(dir, messages, { enabled: true });
    expect(Array.isArray(out[2].content)).toBe(true);
    expect(out[0].content).toBe(messages[0].content);
  });
});
