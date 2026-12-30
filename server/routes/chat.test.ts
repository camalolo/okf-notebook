import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  READONLY_TOOLS,
  WRITE_TOOLS,
  GIT_TOOLS,
  buildSystemPrompt,
  executeTool,
} from './chat.js';
import type { ToolDefinition } from '../lib/llm.js';
import type { BundleConfig } from '../config.js';

const names = (ts: ToolDefinition[]): string[] => ts.map((t) => t.function.name);

describe('chat tool lists (regression: git tools silently unplugged in 6cb3ac3)', () => {
  it('readonly tools are exactly the safe baseline', () => {
    expect(names(READONLY_TOOLS)).toEqual([
      'read_file',
      'list_files',
      'view_image',
      'extract_text',
      'eval_maths',
      'web_search',
      'web_fetch',
      'erc20_balances',
      'erc20_transfers',
      'portfolio_snapshot',
      'safe_info',
      'aave_positions',
      'dex_quote',
    ]);
  });

  it('readonly tools expose no git, editing, or mail capabilities', () => {
    const ns = names(READONLY_TOOLS);
    for (const n of ns) {
      expect(n).not.toMatch(/^(git_|edit_|create_|delete_|undo_|send_)/);
    }
  });

  it('git inspection tools exist and are full-role only', () => {
    expect(names(GIT_TOOLS)).toEqual(['git_status', 'git_diff', 'git_log']);
    const readonly = new Set(names(READONLY_TOOLS));
    for (const n of names(GIT_TOOLS)) expect(readonly.has(n)).toBe(false);
  });

  it('write tools carry editing + git_commit, not git inspection', () => {
    const ns = new Set(names(WRITE_TOOLS));
    expect(ns.has('git_commit')).toBe(true);
    expect(ns.has('edit_file')).toBe(true);
    expect(ns.has('git_status')).toBe(false);
    expect(ns.has('git_diff')).toBe(false);
    expect(ns.has('git_log')).toBe(false);
  });

  it('no tool name is duplicated across the lists (full set = union)', () => {
    const all = [...names(READONLY_TOOLS), ...names(GIT_TOOLS), ...names(WRITE_TOOLS)];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('buildSystemPrompt advertises only exposed capabilities', () => {
  let bundle: BundleConfig;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'notebook-chat-test-'));
    bundle = {
      id: 'test',
      name: 'Test Bundle',
      path: tmpDir,
      icon: 'book',
      description: 'test bundle',
    };
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('readonly default prompt mentions no git status or editing', async () => {
    const prompt = await buildSystemPrompt(bundle);
    expect(prompt).toContain('read files');
    expect(prompt).not.toContain('check git status');
    expect(prompt).not.toContain('edit_file or create_file');
  });

  it('full-role prompt mentions git and editing', async () => {
    const full = [...names(READONLY_TOOLS), ...names(GIT_TOOLS), ...names(WRITE_TOOLS)];
    const prompt = await buildSystemPrompt(bundle, [], full);
    expect(prompt).toContain('check git status');
    expect(prompt).toContain('edit_file or create_file');
    expect(prompt).toContain('git_commit');
  });

  it('tells the LLM who it is talking to when a user is given', async () => {
    const prompt = await buildSystemPrompt(bundle, [], [], {
      name: 'Laurent',
      email: 'laurent@example.com',
    });
    expect(prompt).toContain('talking to Laurent (laurent@example.com)');

    const noName = await buildSystemPrompt(bundle, [], [], {
      name: '',
      email: 'laurent@example.com',
    });
    expect(noName).toContain('talking to laurent@example.com');
  });

  it('omits the identity line for background tasks without a user', async () => {
    const prompt = await buildSystemPrompt(bundle);
    expect(prompt).not.toContain('talking to');
  });

  it('mentions web_fetch alongside web_search when exposed (digest/agent prompts)', async () => {
    const prompt = await buildSystemPrompt(bundle, [], names(READONLY_TOOLS));
    expect(prompt).toContain('web_search');
    expect(prompt).toContain('web_fetch');
  });

  it('mentions only web_search when web_fetch is not exposed', async () => {
    const prompt = await buildSystemPrompt(bundle, [], ['read_file', 'list_files', 'eval_maths', 'web_search']);
    expect(prompt).toContain('web_search');
    expect(prompt).not.toContain('web_fetch');
  });
});

describe('read_file windowing (keeps huge files from flooding the context)', () => {
  const bigContent = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
  let dir: string;
  let ctx: { bundle: BundleConfig };

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-readfile-'));
    await fs.writeFile(path.join(dir, 'small.md'), '---\ntitle: Small\n---\nhello world\n');
    await fs.writeFile(path.join(dir, 'big.md'), bigContent);
    ctx = {
      bundle: { id: 't', name: 'T', path: dir, icon: '', description: '' },
    };
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns a small file whole', async () => {
    const r = await executeTool('read_file', { path: 'small.md' }, ctx);
    expect(r.content).toBe('---\ntitle: Small\n---\nhello world\n');
    expect(r.truncated).toBeUndefined();
    expect(r.frontmatter.title).toBe('Small');
  });

  it('windows a large file, keeping the serialized result under the tool-message cap', async () => {
    const r = await executeTool('read_file', { path: 'big.md' }, ctx);
    expect(r.truncated).toBe(true);
    expect(r.offset).toBe(0);
    expect(r.total_chars).toBe(bigContent.length);
    expect(r.content).toBe(bigContent.slice(0, 50_000));
    expect(r.note).toContain('offset=50000');
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(60_000);
  });

  it('pages with offset/limit through to the end of the file', async () => {
    const mid = await executeTool('read_file', { path: 'big.md', offset: 50_000, limit: 10_000 }, ctx);
    expect(mid.content).toBe(bigContent.slice(50_000, 60_000));
    expect(mid.truncated).toBe(true);

    const last = await executeTool('read_file', { path: 'big.md', offset: bigContent.length - 100 }, ctx);
    expect(last.content).toBe(bigContent.slice(-100));
    expect(last.truncated).toBe(true);
    expect(last.note).toContain('end of file');
  });

  it('caps limit at the 50000-char window', async () => {
    const r = await executeTool('read_file', { path: 'big.md', limit: 1_000_000 }, ctx);
    expect(r.content.length).toBe(50_000);
  });
});
