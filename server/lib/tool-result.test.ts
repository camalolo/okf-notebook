import { describe, expect, it } from 'vitest';
import {
  capToolText,
  MAX_TOOL_TEXT_CHARS,
  stripToolResult,
  toolResultForLlm,
} from './tool-result.js';

describe('stripToolResult', () => {
  it('drops full before/after contents from an edit_file result, keeping the diff', () => {
    const res = stripToolResult({
      applied: true,
      path: 'log.md',
      oldContent: 'x'.repeat(100_000),
      newContent: 'y'.repeat(100_000),
      diff: '@@ -1 +1 @@\n-a\n+b',
    });
    expect(res).toEqual({
      applied: true,
      path: 'log.md',
      diff: '@@ -1 +1 @@\n-a\n+b',
    });
  });

  it('drops content from create_file / delete_file / undo_edit results', () => {
    expect(stripToolResult({ applied: true, path: 'a.md', content: 'big' })).toEqual({
      applied: true,
      path: 'a.md',
    });
    expect(
      stripToolResult({ deleted: true, path: 'a.md', oldContent: 'big', newContent: '', diff: 'd' }),
    ).toEqual({ deleted: true, path: 'a.md', diff: 'd' });
    expect(
      stripToolResult({ undone: true, path: 'a.md', oldContent: 'a', newContent: 'b', diff: 'd' }),
    ).toEqual({ undone: true, path: 'a.md', diff: 'd' });
  });

  it('leaves read_file / error / scalar results untouched', () => {
    const read = { path: 'a.md', content: 'hello', frontmatter: {} };
    expect(stripToolResult(read)).toBe(read);
    const err = { error: 'File not found' };
    expect(stripToolResult(err)).toBe(err);
    expect(stripToolResult('plain')).toBe('plain');
    expect(stripToolResult(null)).toBe(null);
  });
});

describe('toolResultForLlm', () => {
  it('never includes full file contents (the 2026-12-30 token blowup)', () => {
    const content = 'line\n'.repeat(60_000); // ~300 KB file
    const out = toolResultForLlm({
      applied: true,
      path: 'log.md',
      oldContent: content,
      newContent: content + 'edited\n',
      diff: '@@ -1 +1 @@\n-x\n+y',
    });
    expect(out).not.toContain('oldContent');
    expect(out).not.toContain('newContent');
    expect(JSON.parse(out)).toEqual({
      applied: true,
      path: 'log.md',
      diff: '@@ -1 +1 @@\n-x\n+y',
    });
  });

  it('caps oversized non-write results and appends a truncation note', () => {
    const out = toolResultForLlm({ content: 'z'.repeat(MAX_TOOL_TEXT_CHARS * 2) });
    expect(out.length).toBeLessThan(MAX_TOOL_TEXT_CHARS + 500);
    expect(out).toContain('[… truncated:');
  });

  it('handles undefined/null', () => {
    expect(toolResultForLlm(undefined)).toBe('');
    expect(toolResultForLlm(null)).toBe('null');
  });
});

describe('capToolText', () => {
  it('leaves text under the cap unchanged', () => {
    const r = capToolText('short');
    expect(r).toEqual({ text: 'short', truncated: false });
  });

  it('truncates and uses the provided hint', () => {
    const r = capToolText('a'.repeat(MAX_TOOL_TEXT_CHARS + 10), 'Use offset.');
    expect(r.truncated).toBe(true);
    expect(r.text).toContain('[… truncated: 10 more characters. Use offset.]');
  });
});
