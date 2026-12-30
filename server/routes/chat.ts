import { Router } from 'express';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const simpleGit = require('simple-git') as (cwd: string) => import('simple-git').SimpleGit;
import { createPatch } from 'diff';
import { getBundle, resolveBundlePath } from '../bundles.js';
import {
  beginTurn,
  recordEvent,
  attachSubscriber,
  endTurn,
  turnKey,
} from '../lib/turn-stream.js';
import {
  chatCompletion,
  chatCompletionStream,
  contextLimitFor,
  modelSupportsImageInput,
  sleep,
} from '../lib/llm.js';
import { getSettings } from '../settings.js';
import { buildResumeMessages } from '../lib/resume.js';
import { chatLogger, newTraceId } from '../lib/logger.js';
import { embedAttachments, loadAttachment } from '../lib/attachments.js';
import { ocrImage, ocrPdfPages } from '../lib/ocr.js';
import { extractDocument } from '../lib/doc-extract.js';
import { imageMimeFromExt } from '../lib/vision-ocr.js';
import { imageDataUrl } from '../lib/image-tools.js';
import { webSearch } from '../lib/web-search.js';
import { webFetch } from '../lib/web-fetch.js';
import { balances, transfers, portfolioSnapshot } from '../lib/erc20.js';
import { safeInfo } from '../lib/evm.js';
import { aavePositions, AAVE_CHAINS } from '../lib/aave.js';
import { dexQuote } from '../lib/dex.js';
import { evalMaths } from '../lib/maths.js';
import { mcpManager } from '../lib/mcp-manager.js';
import { validateWorkspaceAuth } from '../lib/workspace-auth.js';
import { ensureGitRepo, isNoCommitsError } from '../lib/git-repo.js';
import { capToolText, stripToolResult, toolResultForLlm } from '../lib/tool-result.js';
import {
  appendEvent,
  renameChat,
  loadChat,
  updateChatMeta,
  autoTitleCandidate,
} from '../chats.js';
import { sendMail } from '../lib/mailer.js';
import type {
  ToolDefinition,
  ChatMessage,
  ChatCompletionResult,
  ChatContentPart,
  ToolCall,
} from '../lib/llm.js';
import { TIMEZONE } from '../config.js';
import type { BundleConfig, User } from '../config.js';

const router = Router();

const SKIP_DIRS = new Set(['node_modules', '.git']);

// read_file window size — kept under MAX_TOOL_TEXT_CHARS so the JSON-escaped
// result (quotes, newlines) still fits inside the tool-message cap.
const MAX_READ_CONTENT_CHARS = 50_000;

// --- Tool definitions -------------------------------------------------------

const READ_FILE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'read_file',
    description:
      'Read a markdown file from the bundle. Returns { path, content, frontmatter }. ' +
      'Large files are windowed: at most 50000 characters per call, with ' +
      '{ offset, total_chars, truncated: true, note } added when the file does not fit — ' +
      'call again with offset (character position) to read the next window, or limit for a smaller one.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the .md file within the bundle.' },
        offset: {
          type: 'number',
          description: 'Optional 0-based character offset to start reading from (large files).',
        },
        limit: {
          type: 'number',
          description: 'Optional maximum number of characters to return (at most 50000).',
        },
      },
      required: ['path'],
    },
  },
};

const LIST_FILES_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'list_files',
    description: 'List all .md files in the bundle. Returns { files: [{ path, title, type }] }.',
    parameters: { type: 'object', properties: {} },
  },
};

const EXTRACT_TEXT_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'extract_text',
    description:
      'Extract the text of a document stored in the bundle (OCR). Use it when you need a ' +
      'document as text — e.g. to save a transcription into a markdown file — or when an ' +
      'attachment was not shown to you inline. Images are transcribed by the multimodal model ' +
      'when it accepts images, otherwise by local tesseract OCR. PDFs use their text layer ' +
      'first and OCR rendered pages when it is empty (pass `pages` to OCR specific pages). ' +
      'Also works for .docx/.doc/.odt/.csv/.html. Returns ' +
      '{ path, kind, method, text, chars, truncated?, pages? }.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Bundle-relative path to an image, PDF, or document.',
        },
        pages: {
          type: 'string',
          description: 'Optional PDF page selection, e.g. "1-3,5". Defaults to the first pages.',
        },
      },
      required: ['path'],
    },
  },
};

const VIEW_IMAGE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'view_image',
    description:
      'Show an image (or specific pages of a PDF) from the bundle to yourself. Use it when the ' +
      'image was not embedded in the conversation, or to look again at a specific page. The ' +
      'content is added to the conversation as a real image — not OCR text. Only available when ' +
      'the active model accepts image input; otherwise use extract_text. Returns ' +
      '{ attached: true, path, kind, pages }.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Bundle-relative path to an image or PDF.' },
        pages: {
          type: 'string',
          description: 'PDF page selection, e.g. "1-3,5" (default: page 1). Max 5 pages per call.',
        },
      },
      required: ['path'],
    },
  },
};

const GIT_STATUS_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'git_status',
    description: 'Get the git working-tree status. Returns { modified, staged, clean }.',
    parameters: { type: 'object', properties: {} },
  },
};

const GIT_DIFF_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'git_diff',
    description: 'Get the git diff of changes. Returns { diff }.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional relative path to diff a single file.',
        },
      },
    },
  },
};

const GIT_LOG_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'git_log',
    description: 'Get recent git commits. Returns { commits }.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum number of commits (default 10).' },
      },
    },
  },
};

// Per-file edit history for undo support. Keyed by absolute resolved path.
const editHistory = new Map<string, { oldContent: string; newContent: string }[]>();

const EDIT_FILE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'edit_file',
    description:
      'Edit an existing file using search-and-replace. Provide old_string (the exact text to find) ' +
      'and new_string (the replacement). old_string must appear exactly once in the file — ' +
      'include enough surrounding context lines to make it unique. Matching is whitespace-tolerant ' +
      '(trailing spaces and tab/space differences are ignored). Always read the file first to get ' +
      'the exact current content. Writes to disk immediately. Use undo_edit to revert. ' +
      'Returns { applied: true, path, diff } or { error }.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file to edit.' },
        old_string: {
          type: 'string',
          description: 'The exact text to find in the file. Must be unique — include context lines if needed.',
        },
        new_string: {
          type: 'string',
          description: 'The replacement text.',
        },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
};

const CREATE_FILE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'create_file',
    description:
      'Create a new file (any type — .md, .gitignore, .json, etc.). Writes to disk immediately. Returns { applied: true, path }.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path for the new file.' },
        content: { type: 'string', description: 'The full content for the new file.' },
      },
      required: ['path', 'content'],
    },
  },
};

const DELETE_FILE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'delete_file',
    description:
      'Delete a file from the bundle. Writes to disk immediately (recoverable via git ' +
      'history if the file was committed). Use for removing duplicate or obsolete files ' +
      'after merging their content elsewhere. To move a file, create_file the new path ' +
      'then delete_file the old one. Returns { deleted: true, path } or { error }.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file to delete.' },
      },
      required: ['path'],
    },
  },
};

const UNDO_EDIT_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'undo_edit',
    description:
      'Undo the most recent edit_file operation on a file, restoring its previous content. ' +
      'Only undoes edits made via edit_file in the current server session. ' +
      'Returns { undone: true, path, diff } or { error } if no edit history exists.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file whose last edit should be undone.' },
      },
      required: ['path'],
    },
  },
};

const GIT_COMMIT_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'git_commit',
    description: 'Stage and commit changes. Returns { committed: true, hash }.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The commit message.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional array of relative paths to stage. Defaults to all changes.',
        },
      },
      required: ['message'],
    },
  },
};

const WEB_SEARCH_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'web_search',
    description:
      'Search the web for current information. Returns ranked, deduplicated results: ' +
      '{ query, provider, count, limit, results: [{ title, url, snippet, score?, relevance?, type?, ' +
      'source_quality?, snippet_type?, provider?, published?, cluster_size? }], stats?, filters?, empty_reason? }. ' +
      'Snippets are answer-focused 400–600 char passages (tune with detail); low-relevance hits are dropped ' +
      '(empty results with empty_reason is an honest no-match, not an error). ' +
      'Filter by site: sites/exclude_sites (domains, path prefixes like "example.com/blog" allowed); by date: ' +
      'date (relative day/week/month/year) or date_from+date_to (YYYY-MM-DD, wins over date) — soft by default, ' +
      'date_strict drops undated/out-of-window hits. ' +
      'Served by the search proxy (server-side provider failover, e.g. "proxy:tavily"); ' +
      'falls back to directly-configured search APIs (exa, tavily, tinyfish, serper) when unavailable. ' +
      'Use web_fetch to read a source page and verify facts.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search query.' },
        num_results: {
          type: 'number',
          description: 'Number of results to request (default 5, max 50).',
        },
        sites: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Restrict results to these domains (e.g. ["arxiv.org", "github.com"]; ' +
            'pasted URLs and path prefixes like "example.com/blog" are normalized).',
        },
        exclude_sites: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exclude these domains from results.',
        },
        date: {
          type: 'string',
          enum: ['day', 'week', 'month', 'year'],
          description: 'Relative publication-date window (soft unless date_strict).',
        },
        date_from: {
          type: 'string',
          description: 'Publication-date lower bound, YYYY-MM-DD (wins over date).',
        },
        date_to: {
          type: 'string',
          description: 'Publication-date upper bound, YYYY-MM-DD.',
        },
        date_strict: {
          type: 'boolean',
          description:
            'Enforce the date window: drop results without a publication date or outside the range.',
        },
        detail: {
          type: 'string',
          enum: ['short', 'medium', 'long'],
          description: 'Snippet length: short (~250), medium (~600, default), long (~1200 chars).',
        },
        snippet_length: {
          type: 'number',
          description: 'Target max snippet chars (120–2000); overrides detail.',
        },
      },
      required: ['query'],
    },
  },
};

const WEB_FETCH_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'web_fetch',
    description:
      'Fetch a web page by URL and return its readable text content (capped at ~20k chars). ' +
      'Goes through the scrape proxy, which also handles JS-heavy and bot-protected pages; ' +
      'a plain direct fetch is the fallback. ' +
      'Use after web_search to read the actual source page — verify facts against page content, not search snippets. ' +
      'Public http(s) URLs only; private/internal addresses are refused; binary files (PDFs, images) usually fail. ' +
      'Returns { url, finalUrl, title?, content, provider?, truncated? } or { error }.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http(s) URL to fetch.' },
      },
      required: ['url'],
    },
  },
};

const ERC20_BALANCES_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'erc20_balances',
    description:
      'List token holdings of an address on EVM chains (read-only Blockscout data). ' +
      'kind="erc20" (default) returns ERC-20 tokens (incl. ERC-404) with symbol, normalized balance and ' +
      'USD value where known; kind="native" returns the native coin balance (gas money: ETH / XDAI / POL) ' +
      'with its USD value; kind="nft" returns NFT collections (ERC-721/ERC-1155) aggregated per contract ' +
      'with instance counts and token ids. chain="all" queries every supported chain in one call ' +
      '(ethereum, gnosis, base, arbitrum, optimism, polygon). reputation="ok" (default) drops tokens ' +
      'Blockscout flags as spam/scam — every row still carries its reputation; reputation="all" keeps ' +
      'everything. Returns { address, kind, tokens: [{ chain, kind, token_address, symbol, name, ' +
      'raw_balance, balance, usd_value, reputation }], chains: [{ chain, ok, rows, error? }] } sorted by ' +
      'USD value (null last); capped at 200 rows with truncated/total. Per-chain errors are reported in ' +
      'chains[] rather than failing the whole call (spam_filtered counts rows dropped by reputation).',
    parameters: {
      type: 'object',
      properties: {
        address: {
          type: 'string',
          description: 'The wallet address (0x-prefixed hex), e.g. 0xe2680516C89bd1D814A21fE6eCbf34eeC2b8793f.',
        },
        chain: {
          type: 'string',
          description:
            'EVM chain: ethereum (default), gnosis, base, arbitrum, optimism, polygon — or "all" to query every chain.',
        },
        kind: {
          type: 'string',
          enum: ['erc20', 'native', 'nft'],
          description: 'What to list: ERC-20 tokens (default), the native coin balance, or NFT collections.',
        },
        reputation: {
          type: 'string',
          enum: ['ok', 'all'],
          description: 'Reputation filter: "ok" (default) drops Blockscout-flagged spam/scam tokens; "all" keeps everything.',
        },
      },
      required: ['address'],
    },
  },
};

const ERC20_TRANSFERS_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'erc20_transfers',
    description:
      'List token transfer events for an address on one EVM chain, newest first — balances say what is held, ' +
      'transfers say what happened (e.g. Aave supply/withdraw churn shows as token movements). Covers ERC-20, ' +
      'ERC-721 and ERC-1155 transfers. Filter by direction (in = received, out = sent, all), a start time ' +
      '(since: ISO date or unix seconds; pagination stops once older events are reached), and optionally one ' +
      'token contract. Returns up to `limit` rows plus a `next_cursor` when more remain — pass it back as ' +
      '`cursor` to continue; when the since bound was reached instead, next_cursor is omitted and ' +
      'reached_since=true. Each row: { timestamp, transaction_hash, direction, from, to, type ' +
      '(token_transfer|token_minting|token_burning), method, token: { address, symbol, name, type, reputation }, ' +
      'value, raw_value, token_id } — no historical USD pricing.',
    parameters: {
      type: 'object',
      properties: {
        address: {
          type: 'string',
          description: 'The wallet address (0x-prefixed hex) whose transfers to list.',
        },
        chain: {
          type: 'string',
          description: 'EVM chain: ethereum (default), gnosis, base, arbitrum, optimism or polygon.',
        },
        direction: {
          type: 'string',
          enum: ['in', 'out', 'all'],
          description: 'Transfer direction relative to the address: "in" (received), "out" (sent), "all" (default).',
        },
        since: {
          type: 'string',
          description: 'Only transfers at or after this time — ISO date (2026-11-01) or unix seconds (1761955200).',
        },
        token: {
          type: 'string',
          description: 'Optional: restrict to one token contract (0x-prefixed hex).',
        },
        cursor: {
          type: 'string',
          description: 'Opaque next_cursor from a previous call, to fetch the next page.',
        },
        limit: {
          type: 'number',
          description: 'Max transfers to return (default 25, max 100).',
        },
      },
      required: ['address'],
    },
  },
};

const PORTFOLIO_SNAPSHOT_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'portfolio_snapshot',
    description:
      'One-call portfolio snapshot for up to 10 addresses: native coin balance + ERC-20 holdings (NFTs ' +
      'optional) normalized to { address, chain, kind, token_address, symbol, name, balance, usd_value, ' +
      'reputation } rows, with per-address/chain USD totals (native_usd, erc20_usd, total_usd, counts) and ' +
      'a grand total via live Blockscout prices. chain defaults to "all" six supported chains. ' +
      'reputation="ok" (default) drops flagged spam rows. Records as_of (ISO time) so the numbers stay ' +
      'auditable/reproducible — re-run the call to snapshot a later state. Rows are capped at 300 ' +
      '(truncated/total_rows then report the cut); per-chain failures are reported in chains[].',
    parameters: {
      type: 'object',
      properties: {
        addresses: {
          type: 'array',
          items: { type: 'string' },
          description: '1–10 wallet addresses (0x-prefixed hex).',
        },
        chain: {
          type: 'string',
          description:
            'EVM chain: ethereum, gnosis, base, arbitrum, optimism, polygon — or "all" (default) for every chain.',
        },
        reputation: {
          type: 'string',
          enum: ['ok', 'all'],
          description: 'Reputation filter for token rows: "ok" (default) drops flagged spam/scam; "all" keeps everything.',
        },
        include_nft: {
          type: 'boolean',
          description: 'Include NFT collection rows too (default false — NFTs carry no USD value).',
        },
      },
      required: ['addresses'],
    },
  },
};

const SAFE_INFO_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'safe_info',
    description:
      'Read a Safe multisig straight from the chain (Safe and SafeL2 proxies): owners, threshold, ' +
      'version and nonce. Returns { chain, address, is_safe, owners[], threshold, policy ("2-of-2"), ' +
      'version, nonce }. Use it to verify who controls a Safe and how many signatures an execution ' +
      'needs instead of trusting notes. Errors when the address is not a Safe.',
    parameters: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'The Safe proxy address (0x-prefixed hex).' },
        chain: {
          type: 'string',
          description: 'EVM chain: ethereum (default), gnosis, base, arbitrum, optimism or polygon.',
        },
      },
      required: ['address'],
    },
  },
};

const AAVE_POSITIONS_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'aave_positions',
    description:
      'Read a wallet Aave v3 position from the chain on one chain (ethereum, gnosis, base, arbitrum, ' +
      'optimism, polygon): supplied and borrowed reserves with balances and USD values (AaveOracle ' +
      'prices), current supply / variable-borrow / stable-borrow APYs (compounded), which reserves are ' +
      'enabled as collateral, and the account health factor, borrowing power, LTV and liquidation ' +
      'threshold from Pool.getUserAccountData(). Use this for protocol state — what a deposit earns, ' +
      'liquidation risk, the borrow side; erc20_balances only shows token balances. Returns { chain, ' +
      'user, as_of, account: {...}, positions: [...] }. health_factor is null when there is no debt.',
    parameters: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'The wallet address (0x-prefixed hex).' },
        chain: {
          type: 'string',
          description: 'EVM chain: ethereum (default), gnosis, base, arbitrum, optimism or polygon.',
        },
      },
      required: ['address'],
    },
  },
};

const DEX_QUOTE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'dex_quote',
    description:
      'Forecast a token swap on one chain before executing it: expected buy amount, price, minimum ' +
      'received (slippage) and the fee/gas breakdown, from CoW Protocol (ethereum, gnosis, arbitrum, ' +
      'base; solver fee + expiry) or LI.FI (all six chains; aggregated route, fee and gas costs). ' +
      'No transaction is created and nothing is signed. `amount` is human units (e.g. "1.5") of the ' +
      'sell token, or of the buy token when side="buy". Tokens are contract addresses or "native". ' +
      'Returns { provider, sell_token, buy_token, sell_amount, buy_amount, price, min_buy_amount_raw?, ' +
      'fee, gas_usd?, valid_to?, route }. Quotes expire — re-quote right before executing.',
    parameters: {
      type: 'object',
      properties: {
        chain: {
          type: 'string',
          description: 'EVM chain: ethereum (default), gnosis, base, arbitrum, optimism or polygon.',
        },
        sell_token: { type: 'string', description: 'Token to sell: contract address or "native".' },
        buy_token: { type: 'string', description: 'Token to buy: contract address or "native".' },
        amount: { type: 'string', description: 'Amount in human units, e.g. "1.5" or "250".' },
        side: {
          type: 'string',
          enum: ['sell', 'buy'],
          description: '"sell" (default) = exact input amount; "buy" = exact output amount.',
        },
        from_address: {
          type: 'string',
          description: 'Optional trader address — improves the quote (approval/balance checks); a Safe or EOA.',
        },
        slippage: {
          type: 'number',
          description: 'Slippage tolerance in percent (default 0.5). Used by the LI.FI provider.',
        },
      },
      required: ['sell_token', 'buy_token', 'amount'],
    },
  },
};

const EVAL_MATHS_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'eval_maths',
    description:
      'Evaluate a mathematical expression with EXACT arithmetic (BigInt rationals — no floating-point ' +
      'errors: 0.1+0.2=0.3, 2^100 exact, 1/3 stays 1/3). Use this for ANY non-trivial calculation ' +
      'instead of computing mentally. Supports + - * / ^ ! , parentheses, implicit multiplication ' +
      '(2(3+4), 2pi), scientific notation (1.5e3), constants (pi, e, tau, phi), and functions: ' +
      'sqrt cbrt abs min max gcd lcm mod pow floor ceil round trunc sign fact comb + trig in radians ' +
      '(sin cos tan asin acos atan) or DEGREES (sind cosd tand asind acosd atand — prefer these for ' +
      'degree angles) + exp ln log2 log10 (log(x) is NATURAL log; use log10/log2 for other bases). ' +
      'Percent: attached % means ÷100 (50% = 0.5; write 200*(1-10%) for "200 minus 10 percent of 200"); ' +
      'spaced a % b is modulo (7 % 3 = 1). Double-based functions (trig, logs, non-perfect roots) give ' +
      '~15 significant digits and are flagged approximate. Returns { result, decimal, fraction?, ' +
      'approximate? } or { error }.',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description:
            'The expression to evaluate, e.g. "0.1 + 0.2", "2^100", "15% * 8400", "comb(52,5)", "tand(45)".',
        },
      },
      required: ['expression'],
    },
  },
};

const SEND_EMAIL_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'send_email',
    description:
      'Send a plain-text email via the local SMTP relay. ' +
      'Returns { messageId, response } on success. Useful for sending summaries, reminders, or notifications.',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Recipient email address. If omitted, sends to the default configured recipient (DIGEST_TO).',
        },
        subject: { type: 'string', description: 'Email subject line.' },
        body: { type: 'string', description: 'Plain-text email body.' },
      },
      required: ['subject', 'body'],
    },
  },
};

export const READONLY_TOOLS: ToolDefinition[] = [
  READ_FILE_TOOL,
  LIST_FILES_TOOL,
  VIEW_IMAGE_TOOL,
  EXTRACT_TEXT_TOOL,
  EVAL_MATHS_TOOL,
  WEB_SEARCH_TOOL,
  WEB_FETCH_TOOL,
  ERC20_BALANCES_TOOL,
  ERC20_TRANSFERS_TOOL,
  PORTFOLIO_SNAPSHOT_TOOL,
  SAFE_INFO_TOOL,
  AAVE_POSITIONS_TOOL,
  DEX_QUOTE_TOOL,
];

/**
 * Git inspection tools (git_status, git_diff, git_log) — read-only git
 * operations, exposed to full-role users only (NOT in READONLY_TOOLS —
 * removed for everyone in 6cb3ac3 by mistake, restored 2026-08-21 as
 * full-role-only). Also given to background agents via extraTools (digest).
 */
export const GIT_TOOLS: ToolDefinition[] = [
  GIT_STATUS_TOOL,
  GIT_DIFF_TOOL,
  GIT_LOG_TOOL,
];

/**
 * Write-capable tools (no send_email — background tasks route mail decisions
 * through their own runner, like the digest's send_digest terminal tool).
 * Used by full-role chat users and by trusted server-side agents (digest
 * cleanup) via bundle-agent's extraTools.
 */
export const WRITE_TOOLS: ToolDefinition[] = [
  EDIT_FILE_TOOL,
  UNDO_EDIT_TOOL,
  CREATE_FILE_TOOL,
  DELETE_FILE_TOOL,
  GIT_COMMIT_TOOL,
];

const FULL_TOOLS: ToolDefinition[] = [
  ...READONLY_TOOLS,
  ...GIT_TOOLS,
  ...WRITE_TOOLS,
  SEND_EMAIL_TOOL,
];

// --- Helpers ----------------------------------------------------------------

/** Recursively list all .md file paths (relative) in a directory. */
export async function listMdFiles(dir: string, prefix: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue; // hidden
    const fullPath = path.join(dir, entry.name);
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      files.push(...(await listMdFiles(fullPath, relPath)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      files.push(relPath);
    }
  }
  files.sort();
  return files;
}

/** Produce a unified diff between two file contents. */
function makeDiff(relPath: string, oldContent: string, newContent: string): string {
  try {
    return createPatch(relPath, oldContent, newContent, 'current', 'proposed', { context: 3 });
  } catch {
    return `--- ${relPath} (current)\n+++ ${relPath} (proposed)\n`;
  }
}

/**
 * Whitespace-tolerant search-and-replace.
 *
 * Tries exact character match first. If that fails, falls back to line-based
 * matching where each line is compared with relaxed whitespace: leading
 * whitespace runs (tabs/spaces) are collapsed to a single space and trailing
 * whitespace is stripped.
 *
 * Returns the full new content, or null if oldStr was not found, matched zero
 * times, or matched more than once (ambiguous).
 */
function searchReplace(content: string, oldStr: string, newStr: string): string | null {
  // Fast path: exact match.
  const exactIdx = content.indexOf(oldStr);
  if (exactIdx !== -1) {
    if (content.indexOf(oldStr, exactIdx + 1) !== -1) return null; // ambiguous
    return content.slice(0, exactIdx) + newStr + content.slice(exactIdx + oldStr.length);
  }

  // Relaxed path: line-based matching.
  const normLine = (l: string): string => {
    const m = l.match(/^([ \t]*)(.*)$/);
    const indent = m![1].replace(/[ \t]+/g, ' ');
    return indent + m![2].replace(/[ \t]+$/g, '');
  };

  const contentLines = content.replace(/\r\n/g, '\n').split('\n');
  const oldLines = oldStr.replace(/\r\n/g, '\n').split('\n');
  const normOld = oldLines.map(normLine);

  let matchCount = 0;
  let matchStart = -1;

  for (let i = 0; i <= contentLines.length - oldLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (normLine(contentLines[i + j]) !== normOld[j]) { ok = false; break; }
    }
    if (ok) {
      matchCount++;
      matchStart = i;
      if (matchCount > 1) return null; // ambiguous
    }
  }

  if (matchCount === 0) return null;

  const before = contentLines.slice(0, matchStart);
  const after = contentLines.slice(matchStart + oldLines.length);
  return [...before, newStr, ...after].join('\n');
}

export interface ToolContext {
  bundle: BundleConfig;
  user?: Express.User;
}

/** Execute a single tool call, returning a JSON-serializable result object. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function executeTool(name: string, args: any, ctx: ToolContext): Promise<any> {
  const { bundle } = ctx;
  const bundlePath = bundle.path;

  switch (name) {
    case 'read_file': {
      const rel = String(args?.path ?? '');
      const resolved = resolveBundlePath(bundlePath, rel);
      const ext = path.extname(resolved).toLowerCase();
      if (ext !== '.md') {
        const image = imageMimeFromExt(ext) !== null;
        const hint = image || ext === '.pdf'
          ? ' — use view_image to look at it, or extract_text for its text'
          : '';
        return { error: `Only .md files can be read with read_file${hint}.` };
      }
      let raw: string;
      try {
        raw = await fs.readFile(resolved, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { error: `File not found: ${rel}` };
        }
        throw err;
      }
      const parsed = matter(raw);
      // Window large files so a single read can't flood the context (a 300 KB
      // file is ~80k tokens, resent on every following call). Small files are
      // returned whole; paged reads carry offset/total_chars/truncated/note.
      const totalChars = raw.length;
      // Number() tolerates numeric strings some models emit.
      const rawOffset = Number(args?.offset);
      const rawLimit = Number(args?.limit);
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(Math.floor(rawLimit), MAX_READ_CONTENT_CHARS)
          : MAX_READ_CONTENT_CHARS;
      const end = Math.min(totalChars, offset + limit);
      if (offset > 0 || end < totalChars) {
        const content = raw.slice(offset, end);
        return {
          path: rel,
          content,
          frontmatter: parsed.data ?? {},
          offset,
          total_chars: totalChars,
          truncated: true,
          note:
            end < totalChars
              ? `Showing characters ${offset}–${end} of ${totalChars}. Call read_file again with offset=${end} for the next window.`
              : `Showing characters ${offset}–${end} of ${totalChars} (end of file).`,
        };
      }
      return { path: rel, content: raw, frontmatter: parsed.data ?? {} };
    }

    case 'view_image': {
      const rel = String(args?.path ?? '');
      if (!rel) return { error: 'path is required' };
      const resolved = resolveBundlePath(bundlePath, rel);
      const ext = path.extname(resolved).toLowerCase();
      const isPdf = ext === '.pdf';
      if (!isPdf && imageMimeFromExt(ext) === null) {
        return { error: 'view_image supports images and PDFs only' };
      }
      if (!(await modelSupportsImageInput())) {
        return {
          error: 'The active model does not accept image input — use extract_text instead.',
        };
      }
      try {
        await fs.access(resolved);
      } catch {
        return { error: `File not found: ${rel}` };
      }
      return {
        attached: true,
        path: rel,
        kind: isPdf ? 'pdf' : 'image',
        pages: typeof args?.pages === 'string' ? args.pages : isPdf ? '1' : undefined,
      };
    }

    case 'extract_text': {
      const rel = String(args?.path ?? '');
      if (!rel) return { error: 'path is required' };
      const resolved = resolveBundlePath(bundlePath, rel);
      let buffer: Buffer;
      try {
        buffer = await fs.readFile(resolved);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { error: `File not found: ${rel}` };
        }
        throw err;
      }
      const ext = path.extname(resolved).toLowerCase();
      const mime = imageMimeFromExt(ext);

      // Image → vision transcription when possible, tesseract otherwise.
      if (mime) {
        const result = await ocrImage(buffer, mime, {
          preferVision: await modelSupportsImageInput(),
        });
        if (!result) return { error: `No text found in image: ${rel}` };
        const capped = capToolText(result.text);
        return {
          path: rel,
          kind: 'image',
          method: result.method,
          text: capped.text,
          chars: result.text.length,
          truncated: capped.truncated,
        };
      }

      // PDF → text layer, then OCR of rendered pages when there is no layer
      // (or when the caller asked for specific pages).
      if (ext === '.pdf') {
        const doc = await extractDocument(buffer, rel);
        const pageSpec = typeof args?.pages === 'string' ? args.pages : undefined;
        if (!pageSpec && doc.text.trim()) {
          const capped = capToolText(doc.text);
          return {
            path: rel,
            kind: 'pdf',
            method: 'text',
            text: capped.text,
            chars: doc.text.length,
            truncated: capped.truncated,
            pages: doc.meta.pages,
          };
        }
        const result = await ocrPdfPages(buffer, {
          pages: pageSpec,
          maxPages: 20,
          preferVision: await modelSupportsImageInput(),
        });
        if (!result || !result.text.trim()) {
          return {
            error:
              'This PDF has no usable text layer and OCR found no text ' +
              '(or pdftoppm is unavailable) — try view_image to read the pages directly.',
          };
        }
        const capped = capToolText(result.text);
        return {
          path: rel,
          kind: 'pdf',
          method: result.method,
          text: capped.text,
          chars: result.text.length,
          truncated: capped.truncated,
          pages: result.totalPages,
          rendered_pages: result.pages,
        };
      }

      // Office / CSV / HTML / plain text → existing extraction pipeline.
      const doc = await extractDocument(buffer, rel);
      if (doc.meta.unsupported) {
        return { error: `Unsupported file type: ${ext || 'unknown'}` };
      }
      const capped = capToolText(doc.text);
      return {
        path: rel,
        kind: 'document',
        method: 'text',
        text: capped.text,
        chars: doc.text.length,
        truncated: capped.truncated,
      };
    }

    case 'list_files': {
      const filePaths = await listMdFiles(bundlePath, '');
      const files = await Promise.all(
        filePaths.map(async (p) => {
          let title: string | undefined;
          let type: string | undefined;
          try {
            const raw = await fs.readFile(path.join(bundlePath, p), 'utf8');
            const fm = matter(raw).data ?? {};
            title = typeof fm.title === 'string' ? fm.title : undefined;
            type = typeof fm.type === 'string' ? fm.type : undefined;
          } catch {
            // skip metadata on read error
          }
          return { path: p, title, type };
        }),
      );
      return { files };
    }

    case 'web_search': {
      const query = String(args?.query ?? '');
      if (!query) return { error: 'query is required' };
      return webSearch(query, {
        numResults: args?.num_results !== undefined ? Number(args.num_results) : undefined,
        sites: args?.sites,
        excludeSites: args?.exclude_sites,
        date: typeof args?.date === 'string' ? args.date : undefined,
        dateFrom: typeof args?.date_from === 'string' ? args.date_from : undefined,
        dateTo: typeof args?.date_to === 'string' ? args.date_to : undefined,
        dateStrict: args?.date_strict === true || args?.date_strict === 'true',
        detail: typeof args?.detail === 'string' ? args.detail : undefined,
        snippetLength: args?.snippet_length !== undefined ? Number(args.snippet_length) : undefined,
      });
    }

    case 'web_fetch': {
      const url = String(args?.url ?? '').trim();
      if (!url) return { error: 'url is required' };
      return webFetch(url);
    }

    case 'erc20_balances': {
      const address = String(args?.address ?? '').trim();
      if (!address) return { error: 'address is required' };
      try {
        return await balances({
          address,
          chains: args?.chain ? String(args.chain) : undefined,
          kind: args?.kind ? String(args.kind) : undefined,
          reputation: args?.reputation ? String(args.reputation) : undefined,
        });
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'erc20_transfers': {
      const address = String(args?.address ?? '').trim();
      if (!address) return { error: 'address is required' };
      try {
        return await transfers({
          address,
          chain: args?.chain ? String(args.chain) : undefined,
          direction: args?.direction ? String(args.direction) : undefined,
          since: args?.since ? String(args.since) : undefined,
          token: args?.token ? String(args.token) : undefined,
          cursor: args?.cursor ? String(args.cursor) : undefined,
          limit: args?.limit !== undefined ? Number(args.limit) : undefined,
        });
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'portfolio_snapshot': {
      const addresses = Array.isArray(args?.addresses)
        ? (args.addresses as unknown[]).map((a) => String(a ?? '').trim()).filter(Boolean)
        : String(args?.addresses ?? '').trim()
          ? [String(args.addresses).trim()]
          : [];
      if (addresses.length === 0) return { error: 'addresses is required (array of 0x addresses)' };
      try {
        return await portfolioSnapshot({
          addresses,
          chain: args?.chain ? String(args.chain) : undefined,
          reputation: args?.reputation ? String(args.reputation) : undefined,
          includeNft: args?.include_nft === true || args?.includeNft === true,
        });
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'safe_info': {
      const address = String(args?.address ?? '').trim();
      if (!address) return { error: 'address is required' };
      try {
        return await safeInfo({ address, chain: args?.chain ? String(args.chain) : undefined });
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'aave_positions': {
      const address = String(args?.address ?? '').trim();
      if (!address) return { error: 'address is required' };
      try {
        return await aavePositions({ address, chain: args?.chain ? String(args.chain) : undefined });
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'dex_quote': {
      const sellToken = String(args?.sell_token ?? '').trim();
      const buyToken = String(args?.buy_token ?? '').trim();
      const amount = String(args?.amount ?? '').trim();
      if (!sellToken || !buyToken) return { error: 'sell_token and buy_token are required' };
      if (!amount) return { error: 'amount is required (human units, e.g. "1.5")' };
      try {
        return await dexQuote({
          chain: args?.chain ? String(args.chain) : undefined,
          sell_token: sellToken,
          buy_token: buyToken,
          amount,
          side: args?.side ? String(args.side) : undefined,
          from_address: args?.from_address ? String(args.from_address) : undefined,
          slippage: args?.slippage !== undefined ? Number(args.slippage) : undefined,
        });
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'eval_maths': {
      const expression = String(args?.expression ?? '').trim();
      if (!expression) return { error: 'expression is required' };
      return evalMaths(expression);
    }

    case 'git_status': {
      await ensureGitRepo(bundlePath);
      const status = await simpleGit(bundlePath).status();
      return {
        modified: status.files
          .filter((f) => f.working_dir !== ' ' || f.index !== ' ')
          .map((f) => f.path),
        staged: status.files
          .filter((f) => f.index !== ' ' && f.index !== '?')
          .map((f) => f.path),
        not_added: status.not_added,
        clean: status.isClean(),
      };
    }

    case 'git_diff': {
      await ensureGitRepo(bundlePath);
      const filePath = args?.path ? String(args.path) : undefined;
      const diff = filePath
        ? await simpleGit(bundlePath).diff(['--', filePath])
        : await simpleGit(bundlePath).diff();
      return { diff };
    }

    case 'git_log': {
      await ensureGitRepo(bundlePath);
      const limit = Number(args?.limit) || 10;
      try {
        const log = await simpleGit(bundlePath).log({ maxCount: limit });
        return {
          commits: log.all.map((c) => ({
            hash: c.hash,
            date: c.date,
            message: c.message,
            author: c.author_name,
          })),
        };
      } catch (err) {
        // Freshly-initialized repo — no commits yet.
        if (isNoCommitsError(err)) return { commits: [] };
        throw err;
      }
    }

    case 'edit_file': {
      const rel = String(args?.path ?? '');
      const oldStr = String(args?.old_string ?? '');
      const newStr = String(args?.new_string ?? '');
      const resolved = resolveBundlePath(bundlePath, rel);
      let oldContent: string;
      try {
        oldContent = await fs.readFile(resolved, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { error: `File not found: ${rel}. Use create_file for new files.` };
        }
        throw err;
      }
      if (!oldStr) {
        return { error: 'old_string is required and must not be empty.' };
      }
      const newContent = searchReplace(oldContent, oldStr, newStr);
      if (newContent === null) {
        return {
          error:
            'old_string was not found in the file (or matched more than once). ' +
            'Read the file first and ensure old_string exactly matches a unique snippet of the current content.',
        };
      }
      // Record edit history for undo.
      let history = editHistory.get(resolved);
      if (!history) {
        history = [];
        editHistory.set(resolved, history);
      }
      history.push({ oldContent, newContent });
      // Write to disk immediately.
      await fs.writeFile(resolved, newContent, 'utf8');
      const displayDiff = makeDiff(rel, oldContent, newContent);
      return { applied: true, path: rel, oldContent, newContent, diff: displayDiff };
    }

    case 'undo_edit': {
      const rel = String(args?.path ?? '');
      const resolved = resolveBundlePath(bundlePath, rel);
      const history = editHistory.get(resolved);
      if (!history || history.length === 0) {
        return { error: `No edit history for ${rel}. Nothing to undo.` };
      }
      const last = history.pop()!;
      let currentContent: string;
      try {
        currentContent = await fs.readFile(resolved, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          // File was deleted since the edit — recreate from history.
          await fs.writeFile(resolved, last.oldContent, 'utf8');
          const diff = makeDiff(rel, '', last.oldContent);
          return { undone: true, path: rel, oldContent: '', newContent: last.oldContent, diff };
        }
        throw err;
      }
      await fs.writeFile(resolved, last.oldContent, 'utf8');
      const diff = makeDiff(rel, currentContent, last.oldContent);
      return { undone: true, path: rel, oldContent: currentContent, newContent: last.oldContent, diff };
    }

    case 'create_file': {
      const rel = String(args?.path ?? '');
      const content = String(args?.content ?? '');
      const resolved = resolveBundlePath(bundlePath, rel);
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      await fs.writeFile(resolved, content, 'utf8');
      return { applied: true, path: rel, content };
    }

    case 'delete_file': {
      const rel = String(args?.path ?? '');
      const resolved = resolveBundlePath(bundlePath, rel);
      let oldContent: string;
      try {
        oldContent = await fs.readFile(resolved, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { error: `File not found: ${rel}` };
        }
        throw err;
      }
      await fs.rm(resolved);
      const displayDiff = makeDiff(rel, oldContent, '');
      return { deleted: true, path: rel, oldContent, newContent: '', diff: displayDiff };
    }

    case 'git_commit': {
      const message = String(args?.message ?? '');
      if (!message) return { error: 'message is required' };
      await ensureGitRepo(bundlePath);
      const g = simpleGit(bundlePath);
      const paths = Array.isArray(args?.paths) ? args.paths : undefined;
      if (paths && paths.length > 0) {
        await g.add(paths);
      } else {
        await g.add('-A');
      }
      const author = ctx.user ? `${ctx.user.name} <${ctx.user.email}>` : undefined;
      const result = author
        ? await g.commit(message, undefined, { '--author': author })
        : await g.commit(message);
      return { committed: true, hash: result.commit };
    }

    case 'send_email': {
      const subject = String(args?.subject ?? '');
      const body = String(args?.body ?? '');
      if (!subject) return { error: 'subject is required' };
      if (!body) return { error: 'body is required' };
      const to = args?.to ? String(args.to) : undefined;
      try {
        const result = await sendMail({ to, subject, body });
        return { messageId: result.messageId, response: result.response };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
}

/**
 * Build the system prompt for a bundle. `mcpToolNames` are the MCP tool
 * names actually exposed for this bundle (per bundle.mcps) — kept dynamic so
 * the prompt never advertises tools the request doesn't have. `toolNames`
 * likewise lists the built-in tools exposed to THIS request (role-dependent);
 * the capability sentences are derived from it so e.g. readonly users are
 * never told they can check git status or edit files. `user`, when given, is
 * the logged-in Google account of whoever is chatting — told to the LLM so it
 * knows who it is talking to.
 */
export async function buildSystemPrompt(
  bundle: BundleConfig,
  mcpToolNames: string[] = [],
  toolNames: string[] = READONLY_TOOLS.map((t) => t.function.name),
  user?: Pick<User, 'name' | 'email'>,
  supportsImages = false,
): Promise<string> {
  const bundlePath = bundle.path;
  const has = (name: string) => toolNames.includes(name);

  const capabilities = [
    ...(has('read_file') ? ['read files'] : []),
    ...(has('git_status') ? ['check git status and history'] : []),
    ...(has('edit_file') ? ['edit files directly'] : []),
  ];
  // "A", "A and B", or "A, B, and C".
  const capSentence =
    capabilities.length <= 1
      ? capabilities.join('')
      : `${capabilities.slice(0, -1).join(', ')}, and ${capabilities[capabilities.length - 1]!}`;

  // Read AGENTS.md (if present).
  let agentsContent = '(none)';
  try {
    agentsContent = await fs.readFile(path.join(bundlePath, 'AGENTS.md'), 'utf8');
  } catch {
    // optional file
  }

  // Read OKF.md (if present).
  let okfContent = '(none)';
  try {
    okfContent = await fs.readFile(path.join(bundlePath, 'OKF.md'), 'utf8');
  } catch {
    // optional file
  }

  // List all files.
  const filePaths = await listMdFiles(bundlePath, '');
  const fileList = filePaths.length > 0 ? filePaths.map((p) => `- ${p}`).join('\n') : '(no files)';

  const userLine = user
    ? `You are talking to ${user.name || user.email} (${user.email}). Git commits are authored in their name.`
    : '';

  // Reply-language contract. Stated twice — once up front (primacy) and once as
  // the last line of the prompt (recency) — because bundle content, tool
  // outputs, and chat history can be in another language and drown a single
  // mention (observed: all-English questions answered in Chinese).
  const languageRules = [
    '## Reply language (mandatory)',
    'Detect the language of the user\'s own words in their latest message and reply in',
    'THAT language — every turn, including short follow-ups like "ok", "nice", or a',
    'terse status report. NONE of the following ever determine the reply language, no',
    'matter how much of the context they fill: pasted/quoted text, bundle files, tool',
    'outputs, calendar entries, AGENTS.md, OKF.md, or earlier messages in the chat',
    'history. Example: an all-Chinese notebook plus a Chinese document plus an English',
    'question ⇒ reply in English. A language note in AGENTS.md (e.g. "draft messages',
    'for school staff in Chinese") applies ONLY to artifacts the user asked you to',
    'draft for someone else — NEVER to your replies to the user. Keep code, commands,',
    'file paths, identifiers, proper names, and direct quotes untranslated; when',
    'editing bundle files, match the language of the surrounding content, not of the',
    'request.',
  ];
  const languageReminder =
    'REMINDER — Reply language: reply in the language of the user\'s own words in their ' +
    'latest message, never in the language of the bundle content or chat history.';

  return [
    `You are an AI assistant helping manage an OKF knowledge bundle called "${bundle.name}".`,
    '',
    userLine,
    '',
    ...languageRules,
    '',
    `Current date/time: ${new Date().toLocaleString('en-US', {
      timeZone: TIMEZONE,
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    })}`,
    '',
    capabilities.length > 0 ? `You can ${capSentence}.` : '',
    ...(has('edit_file')
      ? [
          'When the user asks you to make changes, use the edit_file or create_file tools.',
          'Changes are applied immediately.',
          '',
          'After making edits, use git_commit to commit the changes if appropriate.',
        ]
      : []),
    '',
    '## Reply language',
    'Reply in the language the user writes their own request in — the wording they',
    'personally chose, not the language of pasted or quoted material. A Chinese document',
    'pasted into an English question gets an English answer; a French question about an',
    'English file gets a French answer. If they mix languages, follow the language of the',
    'sentence that asks for something. Keep code, commands, file paths, identifiers,',
    'proper names, and direct quotes in their original language; when editing bundle files,',
    'match the language of the surrounding content, not the language of the request.',
    '',
    '## Formatting your responses',
    'Your responses are rendered as GitHub-Flavored Markdown. Use markdown formatting',
    'for clarity:',
    '- Use **bold**, *italic*, ~~strikethrough~~, and `inline code`.',
    '- Use GFM tables (| col | col |) instead of ASCII tables for tabular data.',
    '- Use ```fenced code blocks``` for code or ASCII art.',
    '- Use headings (#, ##, ###), bullet lists (-), and numbered lists (1.) to structure',
    '  longer responses.',
    '- Use > blockquotes for quoting.',
    'Avoid raw HTML — use markdown equivalents instead.',
    '',
    '## Linking to files in the bundle',
    'When referencing a file in the bundle, use a markdown link with the file\'s',
    "relative path (no leading slash). Example: [car-log](vehicles/car-log.md).",
    'These links are clickable and will open the file in the built-in reader.',
    'Do NOT use raw HTML <a> tags or absolute paths starting with /. Use the',
    'relative path exactly as it appears in list_files output.',
    '',
    ...(has('web_fetch')
      ? [
          'You also have web_search (ranked web search with site/date filters, snippet-length control',
          'and source-quality/published-date metadata) and web_fetch (read a web page\'s full',
          'text by URL — verify facts against the actual page, not just a search snippet) tools,',
          'and an eval_maths tool for exact calculations — ALWAYS call eval_maths for arithmetic',
          'beyond trivial mental math instead of guessing: it is exact (no floating-point errors)',
          'and free.',
        ]
      : [
          'You also have access to a web_search tool (ranked web search with site/date filters,',
          'snippet-length control and source-quality/published-date metadata), and an eval_maths',
          'tool for exact calculations — ALWAYS call eval_maths for arithmetic beyond trivial',
          'mental math instead of guessing: it is exact (no floating-point errors) and free.',
        ]),
    ...(has('erc20_balances') ||
    has('erc20_transfers') ||
    has('portfolio_snapshot') ||
    has('aave_positions') ||
    has('safe_info') ||
    has('dex_quote')
      ? [
          '',
          'You also have read-only on-chain tools (no wallet keys), covering ethereum, gnosis, base,',
          'arbitrum, optimism and polygon:',
          ...(has('erc20_balances')
            ? [
                '- erc20_balances — token holdings of an address: kind="erc20" (default), kind="native" for',
                '  the gas coin (ETH/XDAI/POL) balance, or kind="nft" for NFT collections; chain="all" for',
                '  every chain at once. reputation="ok" (default) hides API-flagged spam airdrops.',
              ]
            : []),
          ...(has('erc20_transfers')
            ? [
                '- erc20_transfers — transfer history (what actually moved): direction in/out/all, a',
                '  `since` start time, and cursor pagination for long histories.',
              ]
            : []),
          ...(has('portfolio_snapshot')
            ? [
                '- portfolio_snapshot — one call returning normalized rows plus USD totals for up to 10',
                '  addresses (chain="all" by default), with an as_of timestamp for reproducible snapshots.',
              ]
            : []),
          'Use these whenever the user asks about holdings, balances, portfolio values or on-chain',
          'activity instead of guessing or fetching block explorers.',
          ...(has('aave_positions')
            ? [
                '',
                'Protocol-state tools read contracts directly (public RPC, no wallet keys):',
                `- aave_positions — Aave v3 position for one address on ${AAVE_CHAINS.join(', ')}: supplied/`,
                '  borrowed reserves, wallet balance USD values, supply + borrow APYs, collateral flags and',
                '  the account health factor. Use it for what a deposit earns or liquidation risk.',
              ]
            : []),
          ...(has('safe_info')
            ? [
                '- safe_info — a Safe multisig\'s owners, threshold, version and nonce read from the chain',
                '  (verifies "2-of-2" claims instead of trusting notes).',
              ]
            : []),
          ...(has('dex_quote')
            ? [
                '- dex_quote — forecast a swap before executing: expected amount, price, minimum received,',
                '  fees and gas (CoW Protocol or LI.FI). Nothing is signed; re-quote before executing.',
              ]
            : []),
        ]
      : []),
    ...(mcpToolNames.length > 0
      ? [
          '',
          `Additional tools are available in this notebook: ${mcpToolNames.join(', ')}.`,
          'Their exact capabilities are described in the tool definitions — use them',
          'whenever the user\'s request matches what they offer (e.g. gw_ tools for the',
          'user\'s email/calendar, browser_ tools to read specific web pages, ibkr_ tools',
          'for Interactive Brokers account and market data).',
        ]
      : []),
    '',
    '## Documents and images',
    ...(supportsImages && has('view_image')
      ? [
          'Images and PDFs the user attaches are embedded directly in the conversation as images',
          '(PDFs as one image per page, in order) — read them natively; no OCR step is needed.',
          'To look at an image or a specific PDF page already in the bundle, call',
          'view_image(path, pages). To turn a document into text (for example to save it as a',
          'markdown file), call extract_text — whether to transcribe is your decision, it is not',
          'done automatically at upload.',
        ]
      : [
          'Documents the user uploads are extracted to markdown under uploads/ (images and scanned',
          'PDFs via OCR); the original filename is kept in the frontmatter `source` field. The',
          'active model cannot see images directly, so use extract_text(path) when you need the',
          'text of an image or PDF.',
        ]),
    'When a message marks an attachment as a **duplicate**, the exact same document is already',
    'in the bundle: tell the user which existing file it is (link it) and do NOT re-import or',
    're-analyze its content unless they explicitly ask.',
    '',
    'Always read relevant files before editing to understand the current content.',
    '',
    `## Bundle: ${bundle.name}`,
    bundle.description || '(no description)',
    '',
    '## AGENTS.md',
    agentsContent,
    '',
    '## OKF Format',
    okfContent,
    '',
    '## Files in this bundle',
    fileList,
    '',
    languageReminder,
  ].join('\n');
}

// --- SSE helper -------------------------------------------------------------

type SSEEmit = (event: string, data: unknown) => void;

/** Create an SSE emit function bound to a response (already headered). */

// --- Active turn registry -----------------------------------------------------

/**
 * AbortControllers for live chat turns, keyed by `${bundleId}/${chatId}`.
 *
 * Client disconnects (mobile network drops, tab closes) do NOT abort a turn
 * anymore — the loop keeps running and persisting so the client can recover
 * by reloading the timeline. The only way to stop a turn is the explicit
 * `POST /:bundleId/chat/abort` endpoint (the UI's STOP button).
 */
const activeAborts = new Map<string, { controller: AbortController; userId: string }>();

// --- Route ------------------------------------------------------------------

/**
 * POST /:bundleId/chat/abort — explicitly abort the active turn of a chat
 * (the UI's STOP button). Client disconnects alone no longer cancel turns,
 * so stopping requires this call. Returns 404 when no turn is active.
 */
/**
 * GET /:bundleId/chat/stream?chatId=…&since=N — re-attach to a running
 * turn's SSE stream (true reconnect). Replays every buffered event with
 * id > since (the whole turn when since < 0), then live events until the
 * turn's terminal event. `event: gone` + close when nothing is buffered
 * (turn long ended, never started, or the server restarted) — the client
 * falls back to timeline sync.
 */
router.get('/:bundleId/chat/stream', async (req, res, next) => {
  const bundleId = req.params.bundleId as string;
  try {
    const chatId = typeof req.query.chatId === 'string' ? req.query.chatId : '';
    const since = typeof req.query.since === 'string' ? parseInt(req.query.since, 10) : -1;
    if (!chatId) {
      return res.status(400).json({ error: 'chatId is required' });
    }
    // Ownership mirrors every other chat read.
    const session = await loadChat(bundleId, chatId, req.user!.email);
    if (!session) {
      return res.status(404).json({ error: 'Chat not found' });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 25_000);

    let detach: (() => void) | null = null;
    res.on('close', () => {
      clearInterval(heartbeat);
      detach?.();
    });

    try {
      const attached = attachSubscriber(
        turnKey(bundleId, chatId),
        Number.isFinite(since) ? since : -1,
        {
          write: (chunk) => res.write(chunk),
          end: () => res.end(),
        },
      );
      detach = attached.detach;
    } catch {
      // No buffer for this turn.
      res.write('event: gone\ndata: {}\n\n');
      res.end();
    }
  } catch (err) {
    next(err);
  }
});

router.post('/:bundleId/chat/abort', async (req, res, next) => {
  try {
    const bundleId = req.params.bundleId as string;
    const chatId = typeof req.body?.chatId === 'string' ? req.body.chatId : '';
    if (!chatId) {
      return res.status(400).json({ error: 'chatId is required' });
    }
    const entry = activeAborts.get(`${bundleId}/${chatId}`);
    if (!entry) {
      return res.status(404).json({ error: 'No active turn for this chat' });
    }
    if (entry.userId !== req.user?.email) {
      return res.status(403).json({ error: 'Not your chat' });
    }
    chatLogger(newTraceId()).info(`Explicit abort: bundle=${bundleId} chatId=${chatId}`);
    entry.controller.abort();
    return res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /:bundleId/chat — agentic chat with server-side tool use, streamed as
 * Server-Sent Events.
 *
 * Request body: `{ messages: ChatMessage[], chatId?: string }`.
 * When `chatId` is provided, the server persists each event to the chat
 * timeline as it happens (user message, tool calls, assistant response).
 *
 * SSE events: `tool_call`, `content`, `edit_applied`, `retry`, `done`, `error`.
 *
 * A `retry` event is emitted when a transient LLM failure (mid-stream drop,
 * rate limit, empty response) is being retried. It carries
 * `{ attempt, maxAttempts, reason, waitMs }`; any partial content streamed
 * for the failed attempt is discarded and fully re-streamed after the retry,
 * so clients should drop trailing content on receipt.
 *
 * Client disconnects do NOT stop the turn — the loop keeps running and
 * persisting to the timeline (ended by a `turn_end` event) so a reconnecting
 * client can catch up. Only POST /chat/abort (STOP button) cancels work.
 */
router.post('/:bundleId/chat', async (req, res, next) => {
  const bundleId = req.params.bundleId as string;
  const traceId = newTraceId();
  const log = chatLogger(traceId);
  const tStart = Date.now();
  // Registry key for the explicit-abort endpoint — declared here so the
  // outer finally can always unregister the turn.
  let abortKey: string | null = null;
  // Turn stream buffer key — outer catch/finally record the terminal event
  // and release the buffer even when the inner loop throws.
  let streamKey: string | null = null;

  try {
    const bundle = await getBundle(bundleId);
    if (!bundle) {
      log.warn('Bundle not found');
      return res.status(404).json({ error: 'Bundle not found' });
    }

    const chatId: string | null =
      typeof req.body?.chatId === 'string' ? req.body.chatId : null;

    // Resume mode: the last turn was interrupted (killed by a restart, closed
    // by the boot sweep). The client sends no messages; the history is
    // reconstructed server-side from the persisted timeline INCLUDING the
    // interrupted turn's tool results, so the model continues from its
    // actual working state instead of reasoning from scratch.
    const resume = req.body?.resume === true;
    let messages: ChatMessage[];
    if (resume) {
      if (!chatId) {
        return res.status(400).json({ error: 'resume requires a chatId' });
      }
      const session = await loadChat(bundleId, chatId, req.user!.email);
      if (!session) {
        return res.status(404).json({ error: 'Chat not found' });
      }
      try {
        messages = buildResumeMessages(session.events);
      } catch (err) {
        return res.status(400).json({
          error: err instanceof Error ? err.message : 'Nothing to resume',
        });
      }
      log.info(`Resume: reconstructed ${messages.length} msgs from timeline`);
    } else {
      messages = req.body?.messages;
      if (!Array.isArray(messages) || messages.length === 0) {
        log.warn('Bad request: messages missing or empty');
        return res.status(400).json({ error: 'messages (ChatMessage[]) is required' });
      }
    }

    log.info(
      `Request: bundle=${bundleId}, chatId=${chatId ?? 'none'}, ` +
      `${messages.length} msgs, role=${req.user?.role ?? 'unknown'}${resume ? ', resume' : ''}`,
    );

    // Sequential persistence — chains promises to avoid read-modify-write
    // races between concurrent appendEvent calls.
    let persistChain: Promise<void> = Promise.resolve();
    const persist = (event: Parameters<typeof appendEvent>[3]) => {
      if (!chatId) return;
      persistChain = persistChain
        .then(() => appendEvent(bundleId, chatId, req.user!.email, event))
        .catch(() => { /* best-effort */ });
    };
    /** Persist session metadata (lastUsage) through the same chain. */
    const persistUsage = (u: { promptTokens?: number; completionTokens?: number; reasoningTokens?: number }) => {
      if (!chatId) return;
      persistChain = persistChain
        .then(() =>
          updateChatMeta(bundleId, chatId, req.user!.email, {
            lastUsage: { ...u, ts: new Date().toISOString() },
          }),
        )
        .catch(() => { /* best-effort */ });
    };

    // Select tools based on the user's role, and filter MCP tools to the
    // servers enabled for this bundle (`mcps` undefined → all servers).
    const role = req.user?.role;
    const bundleTools = role === 'full' ? FULL_TOOLS : READONLY_TOOLS;
    const mcpTools = mcpManager.getToolDefinitions(bundle.mcps);
    const exposedMcpTools = new Set(mcpTools.map((t) => t.function.name));
    const allTools = [...bundleTools, ...mcpTools];

    const ctx: ToolContext = { bundle, user: req.user };

    // --- SSE headers ---
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // disable nginx buffering
    });
    res.flushHeaders?.();

    // Track client connection state. A disconnect (mobile network drop, tab
    // close, STOP-button fetch abort) does NOT abort the turn — the loop
    // keeps running below and persists every event, so a reconnecting client
    // can catch up from the timeline. Only POST /chat/abort cancels work.
    let clientConnected = true;
    const abortController = new AbortController();
    abortKey = chatId ? `${bundleId}/${chatId}` : null;
    if (abortKey) {
      activeAborts.set(abortKey, { controller: abortController, userId: req.user!.email });
    }
    req.on('close', () => {
      if (clientConnected) {
        log.info(
          `Client disconnected (after ${Date.now() - tStart}ms) — ` +
          'continuing the turn in the background (persists to the timeline)',
        );
      }
      clientConnected = false;
    });

    // SSE heartbeat: the LLM can "think" for minutes before emitting its
    // first token (observed: 182s). During that silence nothing is written
    // to the client, and intermediaries with idle read timeouts close the
    // connection — nginx's `proxy_read_timeout 180s` did exactly that
    // ("upstream timed out while reading upstream", 2026-08-17). A comment
    // line every 25s keeps the connection alive; SSE clients ignore it.
    const heartbeat = setInterval(() => {
      if (!clientConnected) return;
      try {
        res.write(': ping\n\n');
      } catch {
        clientConnected = false;
      }
    }, 25_000);
    res.on('close', () => clearInterval(heartbeat));

    // Turn stream buffer — enables clients to re-attach after a drop or
    // page reload (GET /chat/stream) and continue the SAME event stream.
    streamKey = chatId ? turnKey(bundleId, chatId) : null;
    if (streamKey) beginTurn(streamKey);
    const emit: SSEEmit = (event, data) => {
      // Record regardless of connection — the server-side loop keeps
      // running after a client disconnect, and reconnectors replay this.
      const id = streamKey ? recordEvent(streamKey, event, data) : -1;
      if (!clientConnected) return;
      try {
        if (id >= 0) res.write(`id: ${id}\n`);
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {
        clientConnected = false;
      }
    };

    // Build conversation: system prompt + user-supplied history.
    // Capability check also decides whether uploads are embedded inline.
    const supportsImages = await modelSupportsImageInput();
    const systemPrompt = await buildSystemPrompt(
      bundle,
      [...exposedMcpTools],
      allTools.map((t) => t.function.name),
      req.user,
      supportsImages,
    );
    let callMessages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...messages,
    ];

    // Stamp the current date/time onto the newest user message so the LLM
    // always knows "now" (day of week, date, time, timezone) even in long
    // sessions — e.g. for market-hours reasoning. Only the copy sent to the
    // LLM is stamped; the persisted message and older history stay untouched.
    const now = new Date();
    const local = now.toLocaleString('en-US', {
      timeZone: TIMEZONE,
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });
    const utc = now.toISOString().slice(11, 16);
    const stamp = `[Current date/time: ${local} (UTC ${utc})]`;
    for (let i = callMessages.length - 1; i >= 0; i--) {
      const m = callMessages[i];
      if (m?.role === 'user') {
        const content: ChatMessage['content'] =
          typeof m.content === 'string'
            ? `${stamp}\n\n${m.content}`
            : [{ type: 'text', text: `${stamp}\n\n` }, ...m.content];
        callMessages[i] = { ...m, content };
        break;
      }
    }

    // Embed image/PDF attachments inline for models that accept images. This
    // re-runs from the message text on every turn, so a reloaded or resumed
    // chat (persisted as text only) still shows the attachments. PDFs become
    // one image per page — better than their flattened text layer for columns.
    if (supportsImages) {
      callMessages = await embedAttachments(bundle.path, callMessages, {
        enabled: true,
        log,
      });
    }

    // Persist the new user message at the start of the turn — except in
    // resume mode, where the last user message is already in the timeline
    // (persisting again would duplicate it).
    if (!resume) {
      const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
      // The client sends plain text; inline image parts are added only to the
      // LLM copy above, so the timeline stays small and reloadable.
      if (lastUserMsg && typeof lastUserMsg.content === 'string') {
        persist({ kind: 'user', content: lastUserMsg.content });
      }
    }

    // Accumulate streamed content so we can persist the full assistant message.
    const { model } = await getSettings();
    let turnContent = '';
    let loopIteration = 0;
    // Exact usage accumulated across the turn's LLM rounds (from the API's
    // final-chunk usage reports) — surfaced to the client after each round.
    let usageTotals = { prompt: 0, completion: 0, reasoning: 0 };

    try {
      for (;;) {
        loopIteration++;

        // NOTE: no clientConnected check here — a disconnected client must
        // not stop the turn. The loop runs to completion (or an explicit
        // abort), persisting everything to the timeline.

        // Stream content deltas to the client as they arrive.
        log.debug(`Loop iter ${loopIteration}: calling LLM (${callMessages.length} messages in context)`);

        // LLM call with turn-level retry. `chatCompletionStream` already
        // retries pre-stream HTTP failures (429/5xx); this layer additionally
        // recovers mid-stream drops ("TypeError: terminated"), API errors
        // surfaced inside SSE chunks, and completely empty responses. On a
        // retry, any partial content streamed for the failed attempt is
        // discarded (server-side via turnContent reset, client-side via the
        // `retry` event) and the same request is re-issued — content can
        // never be duplicated.
        const MAX_ATTEMPTS = 4; // 1 initial + 3 retries
        let response: ChatCompletionResult;
        for (let attempt = 1; ; attempt++) {
          try {
            response = await chatCompletionStream(callMessages, allTools, {
              onDelta: (delta) => {
                turnContent += delta;
                emit('content', { text: delta });
              },
              // Thinking-model chain-of-thought — transient UI hint, never
              // persisted and never mixed into content.
              onThinking: (text) => emit('thinking', { text }),
              // Bundle setting: most bundles don't need extended thinking —
              // disabling it removes ~90% of the latency for notes work.
              ...(bundle.thinking !== 'on' ? { thinking: 'off' as const } : {}),
              signal: abortController.signal,
              log,
            });
            if (response.content.trim() === '' && !response.tool_calls?.length) {
              throw new Error('empty response (no content, no tool calls)');
            }
            break;
          } catch (err) {
            // Explicit abort (STOP) — never retried.
            if (
              abortController.signal.aborted ||
              (err instanceof Error && err.name === 'AbortError')
            ) {
              throw err;
            }
            if (attempt >= MAX_ATTEMPTS) throw err;
            const reason = err instanceof Error ? err.message : String(err);
            const waitMs = Math.min(2_000 * 2 ** (attempt - 1), 15_000);
            log.warn(
              `LLM call failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${reason} — ` +
              `retrying in ${waitMs}ms (discarding ${turnContent.length} partial chars)`,
            );
            // Discard partial content from the failed attempt and tell the
            // client to do the same before the retry re-streams the answer.
            turnContent = '';
            emit('retry', { attempt, maxAttempts: MAX_ATTEMPTS, reason, waitMs });
            await sleep(waitMs, abortController.signal); // abort during wait throws
          }
        }

        if (response.usage) {
          const u = response.usage;
          usageTotals = {
            prompt: usageTotals.prompt + (u.promptTokens ?? 0),
            completion: usageTotals.completion + (u.completionTokens ?? 0),
            reasoning: usageTotals.reasoning + (u.reasoningTokens ?? 0),
          };
          emit('usage', {
            // The exact context size of the most recent LLM call (the live
            // context indicator) …
            promptTokens: u.promptTokens,
            completionTokens: u.completionTokens,
            reasoningTokens: u.reasoningTokens,
            // … the active model's context window (indicator colouring) …
            contextLimit: contextLimitFor(model),
            // … and cost totals across this turn's rounds so far (each round
            // re-prefills, so the turn's prompt cost is a sum).
            turnPromptTokens: usageTotals.prompt,
            turnCompletionTokens: usageTotals.completion,
            turnReasoningTokens: usageTotals.reasoning,
          });
          // Persist the exact numbers so a reloaded chat restores the real
          // context size instead of the client's estimate.
          persistUsage({
            promptTokens: u.promptTokens,
            completionTokens: u.completionTokens,
            reasoningTokens: u.reasoningTokens,
          });
        }

        if (response.tool_calls && response.tool_calls.length > 0) {
          // Persist any content accumulated before the tool calls so the
          // timeline preserves the correct text-to-tool ordering.
          if (turnContent.trim()) {
            persist({ kind: 'assistant', content: turnContent });
          }
          turnContent = '';

          // Append the assistant turn carrying all tool calls (once).
          callMessages.push({
            role: 'assistant',
            content: response.content ?? '',
            tool_calls: response.tool_calls,
          });

          // Execute each tool call and feed results back.
          for (const tc of response.tool_calls) {
            // NOTE: no clientConnected check — tools run to completion even
            // after a disconnect so the persisted timeline stays complete.
            const toolName = tc.function.name;
            let parsedArgs: unknown = {};
            try {
              parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
            } catch {
              parsedArgs = {};
            }

            log.debug(`Tool: ${toolName}`, JSON.stringify(parsedArgs).slice(0, 200));
            const tTool = Date.now();
            let result: unknown;
            try {
              if (mcpManager.hasTool(toolName)) {
                if (!exposedMcpTools.has(toolName)) {
                  // Known MCP tool but not enabled for this bundle — refuse
                  // instead of silently executing a hidden capability.
                  result = { error: `Tool "${toolName}" is not enabled for this bundle` };
                } else {
                  // Pre-check: if this is a Google Workspace tool, validate auth
                  // for THE LOGGED-IN USER (refreshing if needed). If the token
                  // can't be refreshed (e.g. 7-day test expiry), short-circuit
                  // so the MCP doesn't hang trying its own browser-based OAuth.
                  if (toolName.startsWith('gw_')) {
                    const ok = await validateWorkspaceAuth(ctx.user?.email ?? '');
                    if (!ok) {
                      result = { error: '__WORKSPACE_AUTH_REQUIRED__' };
                    }
                  }
                  if (result === undefined) {
                    result = await mcpManager.callTool(toolName, parsedArgs, {
                      userEmail: ctx.user?.email,
                    });
                  }
                }
              } else {
                result = await executeTool(toolName, parsedArgs, ctx);
              }
            } catch (err) {
              log.errorTrace(`Tool error: ${toolName}`, err);
              result = {
                error: err instanceof Error ? err.message : String(err),
              };
            }
            log.debug(`Tool done: ${toolName} (${Date.now() - tTool}ms)`);

            // The UI/timeline copy of the result: write tools drop their full
            // before/after file contents here — those live in the
            // `edit_applied` / `proposed` diff card below and must never
            // bloat the tool event, the SSE payload, or (via resume) the
            // model context.
            const compactResult = stripToolResult(result);

            // Emit the tool-call event.
            emit('tool_call', { name: toolName, args: parsedArgs, result: compactResult });

            // Persist tool event.
            persist({ kind: 'tool', toolCall: { name: toolName, args: parsedArgs as Record<string, unknown>, result: compactResult } });

            // For edit_file / create_file, emit an edit_applied event
            // with the diff so the frontend can render a collapsible diff card.
            if (toolName === 'edit_file' || toolName === 'undo_edit') {
              const r = result as {
                path?: string;
                oldContent?: string;
                newContent?: string;
                diff?: string;
                error?: string;
              };
              if (!r.error) {
                emit('edit_applied', {
                  type: 'edit',
                  path: r.path,
                  oldContent: r.oldContent,
                  newContent: r.newContent,
                  diff: r.diff,
                });
                persist({
                  kind: 'proposed',
                  change: {
                    id: tc.id,
                    type: 'edit',
                    path: r.path ?? '',
                    oldContent: r.oldContent,
                    newContent: r.newContent ?? '',
                    status: 'applied',
                  },
                });
              }
            } else if (toolName === 'create_file') {
              const r = result as { path?: string; content?: string; error?: string };
              if (!r.error) {
                emit('edit_applied', {
                  type: 'create',
                  path: r.path,
                  newContent: r.content,
                });
                persist({
                  kind: 'proposed',
                  change: {
                    id: tc.id,
                    type: 'create',
                    path: r.path ?? '',
                    newContent: r.content ?? '',
                    status: 'applied',
                  },
                });
              }
            } else if (toolName === 'delete_file') {
              const r = result as {
                path?: string;
                oldContent?: string;
                diff?: string;
                error?: string;
              };
              if (!r.error) {
                emit('edit_applied', {
                  type: 'delete',
                  path: r.path,
                  oldContent: r.oldContent,
                  diff: r.diff,
                });
                persist({
                  kind: 'proposed',
                  change: {
                    id: tc.id,
                    type: 'delete',
                    path: r.path ?? '',
                    oldContent: r.oldContent,
                    newContent: '',
                    status: 'applied',
                  },
                });
              }
            }

            // Append the tool result message. Full-file edit contents are
            // stripped and the payload capped: every later LLM call in the
            // turn re-sends it, so an uncapped 300 KB edit result would cost
            // ~2×80k tokens per subsequent round.
            callMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: toolResultForLlm(result),
            });

            // view_image: the tool only signals WHAT to show. The images are
            // appended as a real user message so the model sees them without
            // base64 data ever entering the persisted tool result/timeline.
            const attach = result as
              | { attached?: unknown; path?: unknown; pages?: unknown }
              | null;
            if (attach?.attached === true && typeof attach.path === 'string') {
              try {
                const loaded = await loadAttachment(bundle.path, attach.path, {
                  pages: typeof attach.pages === 'string' ? attach.pages : undefined,
                  maxPdfPages: 5,
                });
                const pageLabel =
                  loaded.kind === 'pdf'
                    ? ` — page(s) ${loaded.pages.map((p) => p.page).join(', ') || '?'}`
                    : '';
                const parts: ChatContentPart[] = [
                  { type: 'text', text: `[${loaded.path}${pageLabel} — shown below]` },
                ];
                for (const page of loaded.pages) {
                  if (page.page !== undefined) {
                    parts.push({ type: 'text', text: `Page ${page.page}` });
                  }
                  parts.push({
                    type: 'image_url',
                    image_url: { url: imageDataUrl(page.buffer, page.mime) },
                  });
                }
                callMessages.push({ role: 'user', content: parts });
              } catch (err) {
                callMessages.push({
                  role: 'user',
                  content:
                    `[Could not display ${attach.path}: ` +
                    `${err instanceof Error ? err.message : String(err)} — use extract_text instead.]`,
                });
              }
            }
          }
          // Continue the loop — the model may issue more calls or answer.
          continue;
        }

        // No tool calls: content was already streamed via the callback.
        // Persist the final assistant message.
        if (!turnContent.trim()) {
          log.warn(`LLM returned empty content — no tool calls, no text (iter=${loopIteration}). User will see an empty response.`);
        } else {
          log.info(`Turn complete (${Date.now() - tStart}ms, ${loopIteration} iter, ${turnContent.length} chars)`);
        }
        persist({ kind: 'assistant', content: turnContent });
        persist({ kind: 'turn_end' });
        emit('done', {
          usage: {
            promptTokens: usageTotals.prompt,
            completionTokens: usageTotals.completion,
            reasoningTokens: usageTotals.reasoning,
          },
        });
        // Auto-retitle: right after the first reply, replace the truncated
        // first-message title with an LLM-generated one (fire-and-forget,
        // sequenced after the pending persists so it can't race them).
        if (chatId) {
          scheduleAutoTitle(persistChain, bundleId, chatId, req.user!.email, log);
        }
        if (clientConnected) res.end();
        return;
      }
    } catch (err) {
      // If the abort signal fired (explicit STOP via /chat/abort), persist
      // what we have without surfacing an error.
      if (abortController.signal.aborted) {
        log.info(`Turn aborted by explicit stop (after ${Date.now() - tStart}ms, ${turnContent.length} chars accumulated)`);
        if (turnContent.trim()) {
          persist({ kind: 'assistant', content: turnContent });
        }
        persist({ kind: 'turn_end' });
        // Terminal marker for re-attached clients (the primary client is
        // gone or stopping; the buffer's subscribers need closure too).
        if (streamKey) recordEvent(streamKey, 'done', { aborted: true });
        // A stopped first turn still produced a reply (partial) — worth
        // titling. Same fire-and-forget-after-persists pattern as above.
        if (chatId) {
          scheduleAutoTitle(persistChain, bundleId, chatId, req.user!.email, log);
        }
        if (clientConnected) res.end();
        return;
      }
      log.errorTrace(`Turn failed (bundle=${bundleId} chatId=${chatId}, iter=${loopIteration})`, err);
      const errMsg = err instanceof Error ? err.message : String(err);
      // Persist error + whatever content was accumulated.
      persist({ kind: 'error', content: errMsg });
      persist({ kind: 'assistant', content: turnContent || '⚠️ This response was interrupted.' });
      persist({ kind: 'turn_end' });
      emit('error', { message: errMsg });
      if (clientConnected) res.end();
    }
  } catch (err) {
    log.errorTrace('Fatal error', err);
    // If headers weren't sent yet (early failure), fall through to error handler.
    if (!res.headersSent) {
      return next(err);
    }
    // Already streaming — best-effort error event then close.
    try {
      const msg = String(err);
      if (streamKey) recordEvent(streamKey, 'error', { message: msg });
      res.write(`event: error\ndata: ${JSON.stringify({ message: msg })}\n\n`);
    } catch {
      // ignore
    }
    res.end();
  } finally {
    if (streamKey) endTurn(streamKey);
    if (abortKey) activeAborts.delete(abortKey);
  }
});

// --- Compaction -------------------------------------------------------------

/**
 * Tool that lets the LLM name the chat session. Used by /compact and /retitle
 * so the title comes out of the same query instead of a separate round-trip.
 */
const SET_TITLE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'set_title',
    description:
      'Set the chat session title. Call exactly once with a concise title for the conversation.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Concise conversation title: 4-8 words, max 60 characters, Title Case.',
        },
      },
      required: ['title'],
    },
  },
};

/** Extract the title from a `set_title` tool call in a completion result. */
function extractSetTitle(result: {
  content: string;
  tool_calls?: ToolCall[];
}): string | null {
  for (const tc of result.tool_calls ?? []) {
    if (tc.function.name !== 'set_title') continue;
    try {
      const args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      const t = typeof args?.title === 'string' ? args.title.trim() : '';
      if (t) return t.replace(/^["']|["']$/g, '').slice(0, 60);
    } catch {
      // malformed arguments — ignore this call
    }
  }
  return null;
}

/**
 * POST /:bundleId/compact — summarise the conversation so far into a compact
 * context block. The summary replaces all prior messages as the starting point
 * for future LLM calls. The summary text is persisted as a `compaction` event
 * and returned to the client (which renders a divider, not the summary text).
 * The same query also refreshes the chat title via the set_title tool.
 */
router.post('/:bundleId/compact', async (req, res, next) => {
  const log = chatLogger(newTraceId());
  try {
    const bundle = await getBundle(req.params.bundleId as string);
    if (!bundle) return res.status(404).json({ error: 'Bundle not found' });

    const messages = req.body?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages (ChatMessage[]) is required' });
    }

    const chatId: string | null =
      typeof req.body?.chatId === 'string' ? req.body.chatId : null;

    const summaryRequest: ChatMessage[] = [
      {
        role: 'system',
        content: [
          'You are a conversation summarizer. The messages below are a conversation',
          `between a user and an AI assistant working with a knowledge bundle called "${bundle.name}".`,
          '',
          'Summarize the conversation in comprehensive detail. You MUST preserve:',
          '- Every fact, decision, and conclusion reached',
          '- All file names, paths, and content discussed or edited',
          '- Code snippets, commands, and technical details',
          '- User preferences, instructions, and constraints',
          '- The current state of any tasks, proposals, or pending actions',
          '- Any URLs, dates, amounts, or other specific data',
          '- Questions that were asked but not yet answered',
          '',
          'Write the summary as a direct reference document. Do NOT use phrases like',
          '"the user asked" or "the assistant replied" — state the information directly.',
          'The summary will replace the conversation history as context for future exchanges,',
          'so it must contain everything needed to continue seamlessly.',
          '',
          'Additionally, call the set_title tool exactly once with a concise title for the',
          'whole conversation: 4-8 words, max 60 characters, Title Case, specific nouns',
          '(file names, features, entities) over vague words, no quotes, period, or emoji.',
          'Write the full summary as your message content FIRST, then call set_title.',
        ].join('\n'),
      },
      ...messages,
      {
        role: 'user',
        content:
          'Summarize the entire conversation above in comprehensive detail, preserving every fact, decision, file reference, and technical detail.',
      },
    ];

    log.info(`Compact: ${messages.length} msgs, chatId=${chatId ?? 'none'}`);

    // Models often emit a tool call with empty content, intending to write the
    // text after seeing the tool result — but a single completion never gets
    // that far. Run a tiny follow-up loop: acknowledge set_title, ask again,
    // until we have summary text (max 3 rounds).
    let result = await chatCompletion(summaryRequest, [SET_TITLE_TOOL], {
      thinking: bundle.thinking === 'on' ? undefined : 'off',
      log,
    });
    let summary = result.content.trim();
    for (let round = 0; round < 3 && !summary && result.tool_calls?.length; round++) {
      log.info(`Compact round ${round + 1}: content empty after tool call — requesting summary`);
      summaryRequest.push({
        role: 'assistant',
        content: result.content ?? '',
        tool_calls: result.tool_calls,
      });
      for (const tc of result.tool_calls) {
        summaryRequest.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(
            tc.function.name === 'set_title'
              ? { ok: true, note: 'Title set. Now write the full summary as your reply.' }
              : { error: 'Unexpected tool — reply with the summary text instead.' },
          ),
        });
      }
      result = await chatCompletion(summaryRequest, [SET_TITLE_TOOL], {
        thinking: bundle.thinking === 'on' ? undefined : 'off',
        log,
      });
      summary = result.content.trim();
    }

    // No summary text means the compaction would silently wipe context —
    // refuse instead of persisting an empty event.
    if (!summary) {
      return res
        .status(502)
        .json({ error: 'The model returned no summary text — compaction aborted, history untouched.' });
    }

    // Persist the compaction event to the chat timeline.
    if (chatId) {
      try {
        await appendEvent(bundle.id, chatId, req.user!.email, {
          kind: 'compaction',
          content: summary,
        });
      } catch {
        // best-effort
      }
    }

    // Refresh the title in the same query — no separate retitle round-trip.
    const title = extractSetTitle(result);
    if (chatId && title) {
      try {
        await renameChat(bundle.id, chatId, req.user!.email, title);
      } catch {
        // best-effort
      }
    }

    res.json({ summary, title: title ?? undefined });
  } catch (err) {
    log.errorTrace('Compact failed', err);
    next(err);
  }
});

// --- Retitle ----------------------------------------------------------------

/**
 * Ask the LLM for a concise, meaningful chat title from a conversation.
 * Returns null when the model gave nothing usable. Used by the manual
 * /retitle route and by the automatic post-first-reply retitle.
 */
async function generateChatTitle(
  bundle: BundleConfig,
  messages: ChatMessage[],
  log: ReturnType<typeof chatLogger>,
): Promise<string | null> {
  const titleRequest: ChatMessage[] = [
    {
      role: 'system',
      content: [
        'You generate concise, highly identifiable chat titles.',
        'The title must help the user instantly recall what this conversation was about.',
        'Rules:',
        '- 4 to 8 words, never more than 60 characters',
        '- Focus on the core topic, task, or outcome — not greetings or small talk',
        '- Use specific nouns (file names, feature names, entities) over vague words',
        '- No quotes, no trailing period, no emoji',
        '- Title case',
        'Analyze the conversation, then call the set_title tool with the title.',
        'Do not reply with any other content.',
      ].join('\n'),
    },
    ...messages,
    {
      role: 'user',
      content: 'Generate a concise title for this conversation.',
    },
  ];

  log.info(`Title generation: ${messages.length} msgs`);
  const result = await chatCompletion(titleRequest, [SET_TITLE_TOOL], {
    thinking: bundle.thinking === 'on' ? undefined : 'off',
    log,
  });
  // Prefer the tool call; fall back to plain content if the model answered
  // in text instead of calling the tool.
  const title =
    extractSetTitle(result) ??
    result.content.trim().replace(/^["']|["']$/g, '').slice(0, 60);
  return title || null;
}

/**
 * Replace the truncated first-message auto-title with an LLM-generated one
 * once the first reply has landed. Fire-and-forget: called at the end of a
 * turn (sequenced after the pending persists so it can't race appendEvent's
 * read-modify-write), it must never block or fail the response. Eligibility
 * is decided by autoTitleCandidate — a chat the LLM or the user has already
 * titled is left alone, and only the first exchange qualifies.
 */
async function maybeAutoTitleChat(
  bundleId: string,
  chatId: string,
  userId: string,
  log: ReturnType<typeof chatLogger>,
): Promise<void> {
  try {
    const session = await loadChat(bundleId, chatId, userId);
    if (!session) return;
    const candidate = autoTitleCandidate(session.events, session.title);
    if (!candidate) return;
    const bundle = await getBundle(bundleId);
    if (!bundle) return;
    const title = await generateChatTitle(
      bundle,
      [
        { role: 'user', content: candidate.user },
        { role: 'assistant', content: candidate.assistant },
      ],
      log,
    );
    if (!title) return;
    // Re-check eligibility after the LLM round trip: the user may have sent a
    // second message while the title was being generated (then it's no longer
    // the first exchange), or renamed/compacted the chat meanwhile. The fresh
    // read also minimises the renameChat read-modify-write window against
    // concurrently-appended events.
    const fresh = await loadChat(bundleId, chatId, userId);
    if (!fresh || !autoTitleCandidate(fresh.events, fresh.title)) return;
    await renameChat(bundleId, chatId, userId, title);
    log.info(`Auto-titled chat ${chatId}: "${title}"`);
  } catch (err) {
    // Best-effort — the truncated title stays until a manual retitle.
    log.errorTrace('Auto-title failed', err);
  }
}

/** Schedule the auto-retitle once this turn's pending persists have settled. */
function scheduleAutoTitle(
  persistChain: Promise<void>,
  bundleId: string,
  chatId: string,
  userId: string,
  log: ReturnType<typeof chatLogger>,
): void {
  void persistChain
    .then(() => maybeAutoTitleChat(bundleId, chatId, userId, log))
    .catch(() => { /* best-effort */ });
}

/**
 * POST /:bundleId/retitle — ask the LLM for a concise, meaningful chat title
 * derived from the conversation. Updates the persisted session title.
 */
router.post('/:bundleId/retitle', async (req, res, next) => {
  const log = chatLogger(newTraceId());
  try {
    const bundle = await getBundle(req.params.bundleId as string);
    if (!bundle) return res.status(404).json({ error: 'Bundle not found' });

    const messages = req.body?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages (ChatMessage[]) is required' });
    }

    const chatId: string | null =
      typeof req.body?.chatId === 'string' ? req.body.chatId : null;

    const title = await generateChatTitle(bundle, messages, log);

    if (chatId && title) {
      try {
        await renameChat(bundle.id, chatId, req.user!.email, title);
      } catch {
        // best-effort
      }
    }

    res.json({ title: title ?? '' });
  } catch (err) {
    log.errorTrace('Retitle failed', err);
    next(err);
  }
});

export default router;
