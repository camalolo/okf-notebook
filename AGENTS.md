# Notebook — OKF Knowledge Browser

A web app for browsing/editing OKF (Open Knowledge Format) markdown bundles,
chatting with an LLM that can read files and edit them directly, and managing
git commits — all through an agentic chat interface.

## Commands

```bash
npm install
npm run dev:all    # Vite (5173) + Express (3002) concurrently, both hot-reloading
npm run dev        # frontend only
npm run dev:server # backend only (tsx watch)
npm run build      # typecheck → build UI → compile server (→ dist/, no deploy)
npm run build:server # compile just the server to dist/server/
npm run deploy     # build everything, then deploy to $DEPLOY_DIR
npm run deploy:server # deploy just the server (skip UI rebuild, faster)
npm run lint       # eslint
npm test           # vitest run (one-shot)
npm run test:watch # vitest watch mode
npm start          # production: tsx server/index.ts
```

**Runtime**: Node 20.11+ (server uses `import.meta.dirname`). Requires the bundle
directories referenced in `server/bundles.json` to exist on the local filesystem.
Image/PDF attachments also expect poppler's `pdftoppm` and GraphicsMagick `gm`
on the host (see "Attachments: inline images vs OCR").

**Build output**: `vite.config.ts` builds the UI to `dist/public/`, and
`tsc -p tsconfig.server.json` compiles the server to `dist/server/`.
`scripts/deploy.mjs` deploys the `dist/` tree to the directory named by
`DEPLOY_DIR` (env var, or a `DEPLOY_DIR=` line in `.env`); it exits with an
error when neither is set.

## Deployment & Service Management

Both the UI and the compiled server are deployed to the same directory
(`DEPLOY_DIR`, e.g. `/srv/notebook`). Express serves both the API and the
static UI from a single process. The production layout is:

```
{DEPLOY_DIR}/
  public/            ← Vite build output (served by Express)
    index.html
    assets/          ← Vite hashed bundles
  server/            ← Compiled backend (plain JS, not TS)
    index.js
    routes/
    lib/
    node_modules/    ← production deps (npm install --omit=dev)
    package.json
    bundles.json     ← runtime (seeded on first start)
    data/            ← runtime (session store)
  data/
    chats/           ← runtime (chat persistence, one level above server/)
  .env               ← copied from Sources/Notebook/.env during deploy
```

The backend runs as a **user systemd service** — not a system-level service.

```bash
# Service file (user-level)
# ~/.config/systemd/user/notebook.service

# Deploy everything (UI + server)
npm run deploy         # build + deploy both
npm run deploy:server  # deploy just the server (skip UI rebuild, faster)

# Then restart the service to pick up new server code
systemctl --user restart notebook.service

# Check status / view logs
systemctl --user status notebook.service
journalctl --user -u notebook.service -f
journalctl --user -u notebook.service --since "5 min ago"
```

**How `npm run deploy` works** (in order):
1. `tsc -b` — typecheck frontend
2. `vite build` — build UI to `dist/public/` (`emptyOutDir: true`)
3. `tsc -p tsconfig.server.json` — compile server TS → `dist/server/`
4. `scripts/deploy.mjs` — copy `dist/public/` → `{DEPLOY_DIR}/public/`,
   copy `dist/server/` → `{DEPLOY_DIR}/server/`, `npm install --omit=dev`,
   copy `.env`

**The systemd service runs compiled JS** (`node server/index.js`), not `tsx` on
source files. The service `WorkingDirectory` is `{DEPLOY_DIR}`.

**Runtime data is preserved across deploys**: `server/bundles.json`, `server/data/`,
and `data/chats/` are not wiped. The deploy script cleans `public/` (stale assets)
but never touches the server runtime data.

**Common mistake**: starting the server manually with `npx tsx server/index.ts &`
or `nohup` — this creates a competing process on port 3002 that shadows the
systemd service, with stdout going nowhere useful. Always use `systemctl --user`.

## Architecture

```
src/     ← React 19 SPA (Vite, React Router)
server/  ← Express 5 API (Passport Google OAuth, simple-git, MCP client)
deploy/  ← example nginx reverse-proxy config
```

### Request flow

- nginx is a pure reverse proxy: all requests (UI, API, SSE) go to Express on
  `localhost:3002` (`proxy_buffering off` for SSE; 180s read timeout). Express
  serves static files from `public/` and provides the SPA fallback for
  client-side routing.
- In dev, Vite proxies `/api/notebook` → `localhost:3002` (see `vite.config.ts`).

### PWA install (mobile "Install on your phone?" prompt)

The app is an installable PWA (kasa-web-ui-style, but with a friendlier
full-screen prompt instead of a toolbar button):

- `public/manifest.webmanifest` + icons in `public/icons/` (notebook glyph on
  purple gradient; `maskable-512.png` is the full-bleed variant, icons were
  generated with GraphicsMagick — note `convert`/`composite` here are GM, not
  ImageMagick, and `-alpha`/`-composite` flags don't exist).
- `public/sw.js` — deliberately minimal service worker: cache-first **only**
  for `/assets/*` (Vite content-hashed, immutable). Navigations, `/api/*`,
  and everything else always hit the network — no offline app shell, no
  stale-shell-after-deploy trap. Registered in `src/main.tsx` **prod builds
  only** (`import.meta.env.PROD`). Bump `CACHE_NAME` if you change caching.
- `index.html` carries the PWA metas plus a tiny inline script that captures
  `beforeinstallprompt` before React mounts (stashes it on
  `window.__notebookInstallPrompt`; the event can fire pre-hydration).
- `src/hooks/useInstallPrompt.ts` — detection logic: Android/Chromium uses the
  native install dialog (deferred `beforeinstallprompt`), iOS Safari (which
  never fires that event) gets Share → Add to Home Screen step-by-step
  instructions. Desktop never auto-prompts. `display-mode: standalone`
  suppresses everything once installed; "Not now" is remembered in
  `localStorage` (`nb-install-dismissed-at`) for 14 days.
- `src/components/InstallPrompt.tsx` — the full-screen dialog (rendered from
  `App.tsx`, post-login only). Auto-shows ~1.2s after mount on mobile when
  eligible; also openable anytime via the user menu → "Install app"
  (dispatches `SHOW_INSTALL_PROMPT_EVENT`).
- Server: `express.static` sets `Cache-Control: no-cache` on `sw.js` and
  `*.webmanifest` so installs/updates aren't blocked by stale caches.

- All API routes mount under `/api/notebook/` (`server/index.ts`):
  - `/auth/*` — Google OAuth + `/me` + `/logout`
  - `/bundles/*` — bundle CRUD + composed sub-routers (`files`, `git`, `chat`)
  - `/chats/*` — chat session persistence (separate from the chat *agent* route)
  - `/settings/*` — global settings (AI model)
  - `/mcps` — MCP server registry CRUD + status (Settings → "MCP servers" and
    the per-bundle toggles)
  - (full-text search is also mounted under `/bundles` — see `server/routes/search.ts`)

### Agentic chat loop (`server/routes/chat.ts`)

`POST /:bundleId/chat` is the core. It is **not** a single LLM call — it's a
`for(;;)` server-side loop streamed as SSE:

1. Build a system prompt from the bundle's `AGENTS.md`, `OKF.md`, file list, and
   current date (in `TIMEZONE`, default the server's own timezone).
2. Call the LLM via `chatCompletionStream()` with tool definitions, forwarding
   content deltas to the client as they arrive.
3. If the LLM returns `tool_calls`, execute each (built-in bundle tool or MCP),
   append results to the message history, emit `tool_call` SSE events, and loop.
4. When the LLM returns plain content (no tool calls), emit a final `done`
   event and end the stream.

SSE events: `tool_call`, `content`, `thinking`, `usage`, `edit_applied`,
`retry`, `done`, `error` — each written with an `id:` (monotonic per turn).
The frontend (`src/services/chat.ts`) hand-parses the SSE stream from a
`ReadableStream` (no EventSource — POST is needed).

**True stream reconnect** (`server/lib/turn-stream.ts`): every emitted
event is buffered per running turn (key `${bundleId}/${chatId}`) and
fanned out to subscribers. `GET /:bundleId/chat/stream?chatId=…&since=N`
re-attaches: replays buffered events with id > N (the whole turn when
since < 0), then live events until the terminal one. On a mid-turn stream
drop the client re-attaches from its last seen id (up to 6 attempts)
before falling back to timeline-polling recovery; after a page reload it
re-attaches with a full replay when the tab had stored a stream position
(`localStorage nb-str:*`), so reload recovery streams live (thinking
included) instead of polling. Buffers live 60s past turn end, then drop;
`event: gone` tells the client there is nothing to attach to. Buffers are
in-memory — a server restart mid-turn still needs the boot sweep + Resume
button path.

**Client disconnects do NOT stop a turn.** The loop keeps running and
persisting every event to the chat timeline even after the SSE connection
drops (mobile network blip, tab close, proxy timeout), ending with a
`turn_end` persisted event. A reconnecting client recovers by polling
`loadChat` until `turn_end` appears (ChatPanel's recovery poll / background
watcher) and then rebuilds state from the timeline.

**Resume of interrupted turns**: a restart/crash mid-turn leaves the turn
dead; the boot sweep closes it with `turn_end {interrupted: true}` and the
client offers a **↻ Resume** button. `POST …/chat` with `{chatId, resume:
true, messages: []}` makes the server rebuild the history from the timeline
via `buildResumeMessages` (`server/lib/resume.ts`) — the interrupted turn's
tool calls AND results are replayed as assistant `tool_calls` + `tool`
messages (synthesized `call_resume_*` ids), so the model continues from its
actual working state. The old user message is not re-persisted.

**Retry on transient LLM failures**: `chatCompletionStream` retries
pre-stream HTTP failures (429/5xx) internally; the chat loop adds a
turn-level retry (up to 3 retries, exponential backoff) that also covers
mid-stream drops, API errors inside SSE chunks, and empty responses. On each
retry the server emits a `retry` SSE event `{ attempt, maxAttempts, reason,
waitMs }` and discards the partial content of the failed attempt (the client
drops its trailing content and shows a transient notice); the full answer is
re-streamed, so content is never duplicated.

**Auto-retitle after the first reply**: the placeholder title (a 60-char
truncation of the first user message, set by `appendEvent()` in
`server/chats.ts`) is replaced by an LLM-generated title as soon as the first
turn ends. At the normal-completion and STOP-abort endings, the loop calls
`scheduleAutoTitle()` → `maybeAutoTitleChat()` (in `chat.ts`) fire-and-forget,
sequenced after `persistChain` so it can't race the event appends'
read-modify-write. Eligibility is decided by `autoTitleCandidate()` in
`chats.ts`: exactly one user event, at least one non-empty assistant reply,
and the title still equals the truncation (or "New chat") — a chat the LLM
(compact/retitle) or the user has already titled is never overwritten, and a
first turn that errored is skipped (the reply would be an error placeholder).
The generation itself is the same `generateChatTitle()` prompt the manual
`POST /:bundleId/retitle` route uses (`set_title` tool, content fallback).
The SSE stream is already closed by then, so the client learns the new title
via `scheduleTitleSync()` in `ChatPanel.tsx` — extra `listChats` refreshes 8s
and 20s after a turn settles, which sync the header + history list.

**Abort / STOP**: because disconnects are tolerated, the STOP button must
call `POST /:bundleId/chat/abort` (`abortChat()` in `src/services/api.ts`)
which aborts the turn's registered `AbortController` (tracked in the
`activeAborts` map keyed by `bundleId/chatId`). The loop then persists
whatever assistant content accumulated, records `turn_end`, and ends without
surfacing an error. The client afterwards syncs from the persisted timeline.

### Direct disk editing (LLM writes immediately)

The LLM **writes to disk directly** — there is no human-in-the-loop accept/reject
gate. For `full`-role users the editing tools are:

- `edit_file` — **search-and-replace** (not full-content). Caller provides
  `old_string` (must match uniquely) + `new_string`. Matching is whitespace-tolerant
  (see `searchReplace()` in `chat.ts`): exact match is tried first, then a
  line-based fallback that collapses leading whitespace runs to a single space
  and strips trailing whitespace. Ambiguous (0 or >1) matches return an error
  telling the LLM to re-read the file. After applying, the old/new content pair
  is pushed onto a per-file edit-history map.
- `create_file` — writes a new file (any type, not just `.md`); creates parent dirs.
- `delete_file` — removes a file (used by dedup/moves; recoverable via git history
  if the file was committed).
- `undo_edit` — pops the most recent `edit_file` from the in-memory edit-history
  map and restores the previous content. **History is session-scoped only** (a
  module-level `Map` in `chat.ts`, not persisted) — restarting the server wipes it.
- `git_commit` — stages and commits (author set from the logged-in user).

Each successful `edit_file`/`create_file`/`delete_file`/`undo_edit` emits an
`edit_applied` SSE
event carrying the diff/contents so the frontend can render a collapsible diff
card.

**Tool results are shaped for the LLM context (`server/lib/tool-result.ts`)** —
`toolResultForLlm()` strips the UI-only full-file fields (`oldContent`,
`newContent`, `content`) from write-tool results and caps the JSON at
`MAX_TOOL_TEXT_CHARS` (60 000); `stripToolResult()` does the stripping for the
persisted `tool` event and the `tool_call` SSE payload (the `proposed` event
keeps the full before/after contents for the diff card). Applied at every LLM
boundary: the chat loop (`chat.ts`), the background agent (`bundle-agent.ts`),
and turn resume (`resume.ts`). Reason: the tool description always promised
`edit_file` returns `{applied, path, diff}`, but the raw result also carried
`oldContent`/`newContent` — a one-line edit on a 336 KB `log.md` returned ~700 KB
of JSON, and every subsequent LLM call in the turn re-sent it, burning **15.3M
prompt tokens in a 32-minute chat** (peak 1.04M in one call, "buying-a-new-pc"
notebook, 2026-12-30).

`read_file` is windowed for the same reason: files larger than
`MAX_READ_CONTENT_CHARS` (50 000 chars, under the 60k JSON cap after escaping)
return `{content: first window, offset, total_chars, truncated: true, note}` and
accept `offset`/`limit` (characters) to page. Small files come back whole.

Readonly-role users get only `read_file`, `list_files`, `view_image`,
`extract_text`, `eval_maths`, `web_search`, `web_fetch`, `erc20_balances`,
`erc20_transfers`, `portfolio_snapshot`, `safe_info`, `aave_positions`, and
`dex_quote`. Git inspection (`git_status`, `git_diff`, `git_log`) is
**full-role only** (`GIT_TOOLS` in `chat.ts`, spread into `FULL_TOOLS`;
also given to the digest agent) — they were removed from `READONLY_TOOLS`
by mistake in 6cb3ac3 and restored 2026-08-21. `buildSystemPrompt` derives
its capability sentences from the actually-exposed tool names so the prompt
never advertises tools the request doesn't have.

### Attachments: inline images vs OCR (`server/lib/attachments.ts`)

Upload handling is **model-dependent**. `POST /:bundleId/upload` asks
`modelSupportsImageInput()` (from the `/models` `input_modalities`) and picks
one of two storage modes:

- **Vision model (📷)** — the raw asset is stored verbatim as
  `uploads/<slug>-<hash10>.<ext>` (no markdown extraction, no OCR at upload
  time). The chat reply links to it and the image is embedded inline on every
  turn that references it. `findDuplicate`/dedup is per-mode: asset files are
  matched by the hash suffix in the filename, markdown extractions by
  `sha256` frontmatter, and the two modes deliberately don't recognize each
  other's files.
- **Text-only model** — the previous behavior: `extractDocument()` writes
  `uploads/<slug>.md` with `source`/`source_type`/`hash` frontmatter, images
  go through tesseract (`ocr: 'tesseract'`), scanned PDFs through tesseract
  on rendered pages.

Embedding happens in the chat loop, not at upload: `embedAttachments(bundle.path,
callMessages, …)` scans the user message text for `uploads/…` image/PDF
references (📎 arrow notes, duplicate notes, bare paths), newest-first, and
replaces the text content with `[text part, image_url parts…]`. Budgets:
20 images, 16 MB total, 10 PDF pages (oldest refs past the budget get an
explicit "Not embedded inline … use view_image/extract_text" note, so a
reloaded chat never silently loses an image). Because it re-runs each turn
from the message text, timelines stay small and old/resumed chats still get
their images. This only happens when the active model accepts images.

PDFs are rendered with poppler's `pdftoppm` (`server/lib/pdf-render.ts`, one
invocation per page, 150 DPI default, 10-page default cap); page counts come
from `unpdf`. `server/lib/image-tools.ts` downscales images above 4 MB with
GraphicsMagick `gm` to JPEG ≤ 2048 px; without `gm` the original is kept up to
a 12 MB hard cap, above which embedding fails with a clear error.

The two new built-in tools let the model decide what it needs:

- `view_image(path[, pages])` — returns **only a signal**
  (`{attached, path, kind, pages}`). The loop then appends the loaded images as
  a synthetic `user` message, so base64 never enters a persisted tool result
  or the stored timeline. Requires an image-capable model.
- `extract_text(path[, pages])` — images via `ocrImage` (vision first when the
  model accepts images, tesseract otherwise), PDFs via the text layer (falling
  back to OCR of rendered pages, 20-page cap), office/CSV/HTML/plain text via
  `extractDocument`. Output capped at 60,000 chars.

System dependencies (optional but expected on this host): `poppler-utils`
(`pdftoppm`), `ghostscript` (not used at runtime), and GraphicsMagick (`gm`).
Without poppler, PDF page rendering raises `PdfRenderUnavailableError` and the
tool tells the model to try a different path.

### Exact maths (`eval_maths` built-in tool)

`server/lib/maths.ts` evaluates expressions with **exact BigInt rational
arithmetic** — no floating-point error (`0.1 + 0.2` → `0.3`, `9.99 * 100` →
`999`, `2^128 - 1` exact). Available to all roles (part of
`READONLY_TOOLS` in `chat.ts`). Supports `+ - * /` (spaced `%` = modulo,
attached `%` = ÷100), `^`, `!`, implicit multiplication (`2(3+4)`, `2pi`),
scientific notation, constants (`pi`, `e`, `tau`, `phi`), and functions
(`sqrt`, `cbrt`, `gcd`, `lcm`, `mod`, `fact`, `comb`, `round(x, digits)`,
trig in radians or degrees — `sind`/`cosd`/`tand` take degrees directly,
which beats `tan(deg(...))` — plus `ln`/`log` (natural)/`log10`/`log2`,
`exp`). Constants (`pi`, `e`, `tau`, `phi`) are **computed at load to 120
significant digits** (Machin's formula, Taylor series, isqrt — not typed
strings), so rational chains like `phi^2 - phi` render dust-free; approx
values render at ≤ 50 significant digits. Double-based results are
**snapped to 15 significant digits** (`sin(pi/6)` → `0.5`, `sqrt(2)^2` →
`2`) and trig dust at special angles snaps to zero (`sin(pi)` → `0`,
`sind(180)` → `0`), all flagged `approximate`.
Non-terminating fractions render as exact `n/d` plus a 30-significant-digit
decimal; computation is size-capped (factorial ≤ 20000, exponent ≤ 100000,
≤ 100000 digits) and renders past 1000 characters are truncated with a
note so the tool can't flood the chat context. The system prompt tells the
LLM to call it for any non-trivial arithmetic.

### LLM backend (`server/lib/llm.ts`)

Calls **any OpenAI-compatible chat-completions API**. The base URL comes from
`LLM_BASE_URL` (default `http://127.0.0.1:3003/api/v1` — a local inference
proxy; the author's setup routes the Z.ai GLM API through it), the key from
`LLM_API_KEY` (legacy alias `INFERENCE_API_KEY`), sent as
`Authorization: Bearer …`. Works with OpenAI, OpenRouter, Z.ai, Ollama, vLLM,
LM Studio, etc. — see `llm.ts`'s header comment for URL shapes.

**Model selection is a global setting** (Settings page → "AI model"):
persisted in `server/data/settings.json` (`server/settings.ts`), defaults to
`LLM_MODEL` (itself defaulting to `glm-5.2`), applied to every LLM call
(chat, digest, uploads, retitles). The dropdown is populated from the
endpoint's `GET …/models` list (`listModels()` in `llm.ts`, 5-min cache);
PUT validates the id against that list. An optional `LLM_MODELS_FILTER` env
regex curates which ids the dropdown offers (useful behind a routing proxy
with a huge catalog). Changes take effect on the next request — no restart
needed.

**Notebooks live under a configurable root** (Settings page → "Notebooks
root"): the same `settings.json` holds `notebooksRoot` (defaults to
`~/Notebooks`, `~` expanded at read time). `addBundle()` only registers
directories **strictly inside** that root (error code `PATH_OUTSIDE_ROOT`;
the root itself is refused, symlinks are re-checked after realpath, and
relative "Add bundle" paths resolve against the root). Changing the root
never moves files and never un-registers existing bundles — but ones left
outside the new root are reported as `outsideBundles` by the settings
GET/PUT and can't be re-registered after removal until they're moved back
in. Helpers: `getNotebooksRoot()`/`isInsideRoot()` in `server/bundles.ts`.

`thinking: {type: "disabled"}` is sent whenever a bundle has not opted
into extended thinking (`bundle.thinking`, Settings → Chat/Digest…). This
applies to chat AND to every background LLM task — digest, OKF cleanup,
retitle, compaction, upload naming — all inherit the bundle's setting via
`chatCompletion`/`runReadOnlyTask`'s `thinking: 'off'` option.

Two functions are exported: `chatCompletionStream` (used by the chat route —
streams content deltas via a callback, accumulates tool-call fragments across
chunks, accepts an `AbortSignal`) and `chatCompletion` (non-streaming, used by
compact/retitle and tests).

### Daily digest (`server/lib/digest.ts`, `server/lib/scheduler.ts`)

Per-bundle config lives in `bundles.json` as
`digest?: { enabled?, intervalDays?, startFrom?, cleanup?, research?, googleUser? }`
(Settings → "Digest…" per bundle; `GET /api/notebook/mcps` feeds the Google
account dropdown from `listWorkspaceUsers()`). `enabled: false` skips the
bundle in the scheduler. `intervalDays` (1 = daily, the default; UI offers
2/4/7/15/30, server accepts any integer 1–30) runs it every N days instead.
`startFrom` (`YYYY-MM-DD`, optional) anchors the schedule: the digest runs on
that date and every `intervalDays` after it — fixed weekdays (Monday + 7 =
always Monday), nothing before the date, missed days caught up at the next
tick without shifting the phase. Without `startFrom` the interval is counted
from the bundle's `lastrun.json` stamp. Both are evaluated by `isDigestDue()`
in `scheduler.ts`; `nextDigestDay()` is the matching "when next" helper (used
in the tick log). A manual `--run-digest` counts as a run. The review horizon
widens from "next 24 hours" to N days in the prompt and decision-tool
descriptions. The time of day stays global. `cleanup: true` runs the OKF
maintenance pass
first (see below). `research: true` runs the knowledge-verification pass
after cleanup (see below). `googleUser` (an email with Workspace tokens on disk)
gives the digest read-only `gw_` tools (calendar + mail subset) routed to that
user's MCP instance via `runReadOnlyTask({ mcpTools, mcpUserEmail })` — one
notebook can digest one person's calendar, another's. Global knobs remain
env-based: `DIGEST_CRON`, `DIGEST_TZ`, `DIGEST_TO`, `DIGEST_DISABLED`.

**OKF cleanup pass** (`server/lib/cleanup.ts`, `server/lib/okf-lint.ts`):
opt-in pre-digest maintenance phase. In order: (0) **fast skip** — if the
working tree is clean and the last commit already is a completed OKF
cleanup commit (`chore(okf):` …, but not the pre-run snapshot message),
the pass is skipped entirely (record `skipped: true`); (1) **pre-cleanup
snapshot commit** — any uncommitted WIP is committed first (message
`chore(okf): snapshot working tree before cleanup`, author "Notebook
Maintenance") so nothing can be lost by mistake; the record's `restorePoint`
is the commit to `git reset --hard` to for undoing the whole pass; (2)
`lintBundle()` computes deterministic OKF conformance issues (missing
`type`/`title`/`description`, unparseable frontmatter, empty bodies,
duplicate titles) to ground the model; (3) an agent loop
(`runReadOnlyTask` + `WRITE_TOOLS` from `chat.ts`: `edit_file`,
`create_file`, `delete_file`, `git_commit` — note `delete_file` is also new
in the chat toolset) fixes the files against the bundle's OKF.md spec and
commits with a `chore(okf):` message; (4) if the tree is still dirty
afterwards, the runner makes a safety commit itself so the digest phase
always starts from a committed state. Cleanup failures are recorded in the
digest record (`cleanup` field) and do NOT abort the digest. Preview a run
manually with `node server/index.ts --run-cleanup [bundleId]` (runs
regardless of the per-bundle setting).

**Knowledge-verification pass** (`server/lib/research.ts`): opt-in
pre-digest research phase (`digest.research`), running after cleanup (if
enabled) and before the review. Where cleanup grounds its edits in a
deterministic lint report, this pass grounds them in the **live web**: a
`runReadOnlyTask` loop (default `READONLY_TOOLS` — which include
`web_search`, `web_fetch`, `erc20_balances`, `erc20_transfers` and
`portfolio_snapshot` — plus `WRITE_TOOLS` via
`extraTools`, author "Notebook Maintenance", max 40 iterations) reads the
bundle's factual claims (numbers, prices, versions, statuses, "as of …"
notes), verifies them online — `web_search` to find candidate sources,
then `web_fetch` to read the actual page (the prompt forbids trusting
snippets for numbers/dates/thresholds) — and surgically edits stale/wrong
passages with "verified <date>" annotations citing the **fetched page URL** (today's date is injected into the
prompt in the digest timezone). Flow mirrors cleanup: (1) pre-research
snapshot commit (`docs(verify): snapshot working tree before research` — a
no-op when cleanup already left a committed tree), (2) the agent verifies
and edits, committing with a `docs(verify):` message, (3) the runner safety
commits if the tree is still dirty. Unlike cleanup there is **no fast
skip** — facts drift daily, so every scheduled run re-verifies (the digest
lastrun gate already limits it to once per day). Hard rules in the prompt:
never invent facts (unverifiable claims are left untouched and reported),
conservative scope ("nothing to verify" is a valid outcome). The run
record (`research` field in the digest record) counts `webSearches`,
`fileWrites`, and commits; failures do NOT abort the digest. Preview with
`node server/index.ts --run-research [bundleId]`.

### MCP servers (`server/lib/mcp-manager.ts`, `server/mcps.ts`)

MCP (Model Context Protocol) servers are spawned as child processes (stdio
transport) and their tools are discovered and exposed to the LLM. The server
set is **runtime data**, not code: persisted in `server/data/mcps.json`
(`server/mcps.ts` — load/save/sanitize, seeded empty on first run) and managed
from **Settings → "MCP servers"** (add/edit/remove/restart; nothing is shipped
by default). Tools are namespaced with a `toolPrefix` to avoid collisions
(`gw_` for Google Workspace). `allowTools` filters which tools each server
exposes. The management routes (`server/routes/mcps.ts`, `full`-role only —
an MCP config is an arbitrary command line on the host) start/restart the
server immediately; a failed start is recorded per-server and surfaced in the
UI (`running: false` + error) rather than rejected.

**Self-healing (stdio children)**: a child process that dies while running
(crash, kill, OOM) is evicted by a `Client.onclose` handler in
`mcp-manager.ts` (logged as `"…" closed — relaunching on next use`), and the
next `callTool` relaunches it via the normal lazy-start path and retries once
— for `perUser` servers only the calling user's instance. Child stderr is
piped through the logger (prefixed `[mcp] "<name>" stderr:`) so crash reasons
land in the journal. Intentional closes (restart/remove/stop) delete the map
entry *before* `close()` so the eviction handler stays quiet.

**google-workspace MCP — single shared instance (vendored fork)**: since
2026-11-17 the `google-workspace` server is a single shared stdio child running
the **vendored fork** at
`/home/laurent/Sources/opencode/tools/google-workspace-mcp/build/index.js`
(fixes vs the old `npx @alanxchen/google-workspace-mcp`: fast link-based
re-auth that never hangs on an interactive browser flow, durable consent
tokens). It is **decoupled from opencode's** `~/.google-workspace-mcp`: the
config carries `env` with `GOOGLE_WORKSPACE_MCP_AUTH_DIR`
(`<DEPLOY_DIR>/var/google-workspace-mcp`, chmod 700 — token.json,
credentials.json and the pending auth-code.json live there, preserved across
deploys since `var/` is outside `public/` and `server/`) and
`GOOGLE_WORKSPACE_MCP_PUBLIC_URL` (`https://notebook.camalolo.com`). On the
first `gw_*` call with no valid token the fork returns a consent link
(`<PUBLIC_URL>/oauth/google/callback` redirect); **notebook's own backend
serves that callback** (`server/routes/oauth-callback.ts`, registered public —
no auth — in `index.ts`): it writes `{code, received_at}` to
`<AUTH_DIR>/auth-code.json`, and the fork exchanges it on the next call and
writes `token.json` in its own auth dir. The redirect URI must be registered
in the OAuth client (console.cloud.google.com, project `camalolo-gws-mcp`).
Keep `.env`'s `GOOGLE_WORKSPACE_MCP_AUTH_DIR` in sync with the env block in
`server/data/mcps.json` — the callback endpoint and the child must point at
the same dir.

**Per-user MCP instances (`perUser: true`)**: a stdio MCP server may opt into
one child process per workspace-connected user, each spawned with
`HOME=server/data/workspace-auth/<email>/` (and a shared `npm_config_cache`).
Chat `gw_*` calls route to the logged-in user's instance
(`callTool(name, args, { userEmail })`), started lazily if they have tokens on
disk. At startup one instance is started per user in `listWorkspaceUsers()`;
if none, a tokenless instance runs for tool discovery.
`restartUserServer(name, email)` is called from the login callback after
tokens are written (it no-ops for servers without `perUser`, like today's
google-workspace). `workspace-auth.ts` still captures per-user tokens at
login (unified OAuth) — they now back `validateWorkspaceAuth()`, the pre-call
gate for `gw_*` tools in chat, not MCP children.

**Per-bundle MCP availability**: each bundle may carry `mcps?: string[]` in
`server/bundles.json` — the MCP server names enabled for that notebook
(`undefined` = all servers, `[]` = none). Edited from Settings → "Tools…"
per bundle (checkboxes fed by `GET /api/notebook/mcps`). Values are validated
against the configured servers at save time (`sanitizeMcps()` in `bundles.ts`).
The chat route filters MCP tools through `getToolDefinitions(bundle.mcps)`,
refuses calls to hidden-but-known MCP tools, and the system prompt only
advertises the exposed tools.

**Why the `browser` server pins `@playwright/mcp@<version> --browser chromium`**:
`@playwright/mcp` ships near-daily releases, and every release bundles a
`playwright-core` that expects a specific chromium build in
`~/.cache/ms-playwright`. Unpinned `npx -y @playwright/mcp` re-resolves
"latest" on every service restart, so each new release broke every browser
tool ("Chromium distribution 'chrome' is not found" / "expected executable at
chromium-NNNN") until someone ran `npx playwright install` — this recurring
every few days was the symptom. Newer versions also switched their default to
the system Chrome channel (`/opt/google/chrome/chrome`), absent on servers
without Google Chrome. The pin + `--browser chromium` freezes the pairing
with the installed build (`chromium-1237` pairs with `0.0.79`). To upgrade
deliberately: change the pin in Settings → MCP servers, then
`npx playwright install chromium` as the service user.

**ibkr** (remote, `https://api.ibkr.com/v1/api/mcp-public`): Interactive
Brokers' **official MCP server** (portfolio, positions, cash, margin, P&L,
market data, watchlists — read + write scopes; the chat LLM cannot place
orders — `mcp.orders.submit` is deliberately not requested). Replaced the old
third-party `ibkr-flex` Flex Web Service binary in 2026-10. Config lives in
`server/data/mcps.json` (`{ name: 'ibkr', url: …, toolPrefix: 'ibkr',
scopes: ['mcp.read', 'mcp.write'] }`). This is a **remote (streamable-HTTP)
MCP server with OAuth 2.0** — the first of its kind in this app:

- Transport: the MCP SDK's `StreamableHTTPClientTransport`; a server with
  `url` set (instead of `command`) uses it. `perUser` is rejected for url
  servers. One grant per server (not per user): whoever signs in exposes
  *their* IBKR account to every notebook user the server is enabled for.
- Auth: RFC 7591 **dynamic client registration** against
  `https://api.ibkr.com/oauth2/register` (no pre-registered secret needed) +
  authorization-code flow with PKCE, public client (`token_endpoint_auth_method:
  none`). Tokens are persisted per server by `FileOAuthProvider`
  (`server/lib/mcp-oauth.ts`) in `server/data/mcp-oauth/<name>.json` (0600)
  and refreshed automatically by the SDK on 401.
- The sign-in is interactive and the server is headless: `startHttpServer`
  never runs the flow on boot — without stored tokens the server starts in a
  "sign-in required" state (`authRequired` in `listServers()`). The user
  clicks **Connect** in Settings → MCP servers: `POST /mcps/:name/authorize`
  runs discovery + registration + PKCE via the SDK's `auth()` and returns the
  IBKR-hosted authorization URL; the browser goes there, IBKR redirects to
  `GET /mcps/:name/oauth/callback` (still `requireFull` — the session cookie
  rides along), which validates the CSRF `state`, exchanges the code, stores
  tokens and restarts the server. "Disconnect" revokes via the discovered
  revocation endpoint and drops the file.
- The redirect URI is derived per-request from `req.protocol` + host
  (`/api/notebook/mcps/<name>/oauth/callback`, same pattern as the Google
  OAuth callback) — IBKR only accepts **HTTPS or loopback** redirect URIs,
  so the notebook must be reached over https (nginx + `trust proxy` as
  usual). If the host changes, the stored client registration is dropped and
  re-registered for the new redirect URI on the next Connect.
- Resilience: a mid-session expiry (`UnauthorizedError` / session errors on
  `callTool`) triggers one transparent `restartServer` + retry; if the grant
  is dead the restart lands in the sign-in state and the chat tool returns a
  "needs sign-in — reconnect from Settings" error the LLM can relay.

**Google Workspace auth short-circuit**: before any `gw_*` tool call, the chat
loop calls `validateWorkspaceAuth(email)` (`server/lib/workspace-auth.ts`) for
the logged-in user. If the access token is stale it attempts a silent refresh
via Google's token API; if that fails (e.g. 7-day test refresh token expired) it
returns the sentinel `{ error: '__WORKSPACE_AUTH_REQUIRED__' }` instead of
calling the MCP — the MCP itself never blocks: the vendored fork's link-based
re-auth surfaces a consent URL as a tool error instead of hanging.

### Web search (`web_search` built-in tool)

The `web_search` tool is a **built-in** tool (not an MCP server) exposed to all
users (readonly + full). It searches the web trying providers in preference
order: **search proxy → exa → tavily → tinyfish → serper**. The search proxy
(`server/lib/search-proxy.ts`) is the **inference proxy's** `GET /api/search`
— the same host that serves the LLM calls, derived from `LLM_BASE_URL` with
its version segment stripped (override with `SEARCH_PROXY_URL`), auth via
`SEARCH_API_KEY` falling back to `LLM_API_KEY`, and no key at all needed from
the LAN. The proxy does its own provider failover server-side; the upstream
it picked is surfaced in the result as `provider: "proxy:<name>"`. A single
429 is retried once per `Retry-After` (capped at 5s). Keyed direct providers
remain as fallback (skipped without an env key, runtime errors fall through):
`EXA_API_KEY`, `TAVILY_API_KEY`, `TINYFISH_API_KEY`, `SERPER_API_KEY`. The
chain lives in `server/lib/web-search.ts`.

**Proxy extras exposed through the tool** (see the llm-proxy spec):

- Request params: `sites` / `exclude_sites` (normalized domain lists, path
  prefixes like `example.com/blog` allowed), `date` (`day|week|month|year`) or
  `date_from`+`date_to` (`YYYY-MM-DD`, explicit wins over `date`), `date_strict`
  (drop undated/out-of-window hits), snippet length via `detail`
  (`short|medium|long` → 250/600/1200) or `snippet_length` (120–2000,
  overrides `detail`), and `num_results` up to 50 (`SEARCH_MAX_RESULTS`
  proxy-side).
  Inputs are validated locally (same rules as the proxy) before any request.
- Response: results are ranked/deduped 400–600 char answer-focused snippets
  carrying `score`, `relevance`, `type`, `source_quality`, `snippet_type`,
  `provider`, `published?` and `cluster_size?`, plus top-level `count`,
  `limit`, `stats?`, `filters?` (echoed values, `applied`/`applied_by`, notes,
  truncation) and `empty_reason?` (`no_relevant_results` is an honest 200
  empty set — no fallback provider is tried).
- Error semantics: proxy `400` (malformed filter/request) is returned
  immediately; `422 filters_unsupported` may still be retried against a
  capable direct provider; `502`/network/429 falls through as before.
- Direct fallbacks are **filter-aware**: Exa/Tavily receive domain + date
  params (Tavily uses advanced search + `chunks_per_source: 3` like the proxy;
  Exa's text cap scales with the snippet window); TinyFish/Serper are skipped
  when sites/dates are requested. A filtered request never silently degrades
  to unfiltered results. Use `web_fetch` to read the full page when the
  snippet is not enough.

### Web fetch (`web_fetch` built-in tool)

`web_fetch` (in `server/lib/web-fetch.ts`) fetches a URL and returns readable
text (20k-char cap), exposed to all users as part of `READONLY_TOOLS`. Two
paths, in preference order: **(1)** the scrape proxy — the inference proxy's
`GET /api/scrape?url=…&format=json` (`depth` left at `auto`; see
`server/lib/search-proxy.ts`), which handles JS-heavy and bot-protected pages
via server-side provider failover and reports `provider`/`title`/`finalUrl`;
any proxy failure (down, 429 after the one retry, 502, 503) falls through to
**(2)** the direct hardened fetch: HTML stripped, 2 MB download cap, 15s
timeout, redirects followed manually with per-hop revalidation (max 5), and
non-text content types (PDF, images) refused. Because the URL comes from the
LLM, the SSRF guard (`assertSafeUrl`) runs *before* either path — the proxy
is never asked to fetch internal addresses either: http(s) only, no embedded
credentials, DNS resolved up front with every address checked against a
private-IP blocklist (loopback, RFC1918, CGNAT, link-local/cloud-metadata,
IPv6 ULA/link-local/mapped-v4). Known accepted residual risks: DNS TOCTOU
rebinding on the direct path, and on the proxy path the redirect targets are
validated by the proxy, not here — both fine for a trusted-user homelab.
PDF pages are unsupported on the direct path (the proxy may or may not
extract them; gov sites often host the authoritative text as PDF — a future
improvement would route those through `doc-extract`).

### Wallet tooling (`erc20_balances`, `erc20_transfers`, `portfolio_snapshot`)

Three **built-in** tools (not MCP servers) exposed to all users (readonly +
full; part of `READONLY_TOOLS`), implemented in `server/lib/erc20.ts`. They
read public Blockscout data only — no wallet key material is involved.

**Chains** — `ethereum`, `gnosis`, `base`, `arbitrum`, `optimism`, `polygon`
(aliases: `eth`, `xdai`/`gno`, `arb`, `op`, `matic`/`pol`; `all` = every
chain). Each maps to a `ChainInfo` with chain id, public instance and native
coin (ETH / XDAI / POL).

**Provider order** — each request tries the **Blockscout PRO API**
(`https://api.blockscout.com/{chainId}/api/v2/…`, `apikey=`) when
`BLOCKSCOUT_API_KEY` is set, then the chain's public v2 instance (keyless).
One free PRO key covers every chain (dev.blockscout.com) — needed in practice:
the official `*.blockscout.com` instances now answer plain HTTP clients with a
Cloudflare challenge (gnosis, base, arbitrum, polygon → 403; ethereum works but
is slow, optimism via `explorer.optimism.io` is open). The error message names
the tried providers and points at `BLOCKSCOUT_API_KEY` when a chain is gated.
Errors are retried once on 429 (honouring `Retry-After`, capped 5s) and 5xx.

- `erc20_balances {address, chain?, kind?, reputation?}` — `kind`:
  `erc20` (default; includes ERC-404), `native` (the gas coin balance from
  `/addresses/{addr}` with its USD value from `/stats`), or `nft`
  (ERC-721/ERC-1155 aggregated per contract: `instances`, `balance` = total
  quantity, first 20 `token_ids`). `chain` defaults to ethereum and accepts
  `all`. `reputation: "ok"` (default) drops rows whose per-token Blockscout
  `reputation` is a spam/scam marker (unknown/null is kept, so nothing is
  hidden silently); `reputation: "all"` keeps everything and rows always carry
  their `reputation`. Result: `{ address, kind, reputation, tokens[], chains:
  [{chain, ok, rows, error?}], spam_filtered?, truncated?, total?, error? }` —
  one blocked chain lands in `chains[]` without failing the call. Rows sorted
  by USD desc (unknown last) and capped at **200**; `raw_balance` keeps exact
  units, `balance` is normalized via BigInt (`10^-decimals`, 10 dp) and
  `usd_value = balance × exchange_rate` rounded to cents.
- `erc20_transfers {address, chain?, direction?, since?, token?, cursor?,
  limit?}` — transfer history, newest first (`/addresses/{addr}/token-transfers`).
  `direction` in/out/all maps to the upstream `filter=to|from` **and** is
  re-checked per row (instances differ). `since` accepts an ISO date
  (`2026-11-01` = UTC midnight), full ISO or unix seconds; pagination stops as
  soon as an older event is seen (`reached_since: true`, no cursor).
  `limit` default 25, max 100; the endpoint serves 50/page, so the tool pages
  upstream until `limit` is filled and returns an opaque `next_cursor`
  (base64url of `next_page_params`) that the caller passes back as `cursor`.
  Rows: `{timestamp, transaction_hash, direction, from, to, type
  (transfer|minting|burning), method, token:{address,symbol,name,type,
  reputation}, value, raw_value, token_id}` — no historical USD pricing.
  Token filter via `token` (contract address).
- `portfolio_snapshot {addresses[], chain?, reputation?, include_nft?}` — one
  call, up to **10 addresses** × one chain or `all` (default): native + ERC-20
  rows (NFT rows when `include_nft: true`), normalized to
  `{address, chain, kind, token_address, symbol, name, balance, usd_value,
  reputation}`, plus `totals: [{address, chain, native_usd, erc20_usd,
  total_usd, erc20_count, nft_count}]`, a grand `total_usd` and `as_of` (ISO
  timestamp) for reproducible portfolio snapshots. Requests run through a
  4-way pool to stay inside free-tier rate limits; native prices are cached
  per chain for 5 minutes. Rows capped at 300 (`truncated`/`total_rows`).

Tests: `server/lib/erc20.test.ts` mocks `fetch` and covers chain routing
(instance + PRO URLs), kind/native/nft rows, reputation filtering, multi-chain
partial failures, transfer pagination/cursor/since/direction, snapshot totals
and error paths.

### Protocol reads (`aave_positions`, `safe_info`, `dex_quote` built-in tools)

Three more **built-in** tools (readonly + full, part of `READONLY_TOOLS`) for
protocol state that token balances cannot show. All read-only, no wallet keys;
implemented in `server/lib/aave.ts`, `server/lib/evm.ts` and `server/lib/dex.ts`.

**Transport** — on-chain reads go through viem public clients over keyless RPC
(PublicNode by default; override any chain with `EVM_RPC_URL_<CHAIN>`, e.g.
`EVM_RPC_URL_GNOSIS`). Multicall3 batches the reads. `toAddress()` normalizes
and checksums; `parseTokenAmount()` converts human decimals exactly.

- `aave_positions {address, chain?}` — Aave v3 on ethereum, gnosis, base,
  arbitrum, optimism, polygon (Pool addresses from the canonical
  aave-address-book, verified live). Four multicall rounds: reserves list +
  `getUserAccountData` + `getUserConfiguration` + provider → oracle prices +
  per-reserve `getReserveData` → user balances on every aToken/debt token →
  decimals/symbol for held reserves. Returns supplied/borrowed amounts with
  AaveOracle-priced USD values, supply/variable/stable APYs (ray rates
  compounded per second), per-reserve collateral flags (the user bitmap packs
  **two bits per reserve**: even = borrowing, odd = collateral) and the account
  health factor (null + note when there is no debt), LTV and liquidation
  threshold. A deposit with collateral disabled shows `collateral_enabled:
  false` and zero account totals — that is the protocol truth, not a bug.
- `safe_info {address, chain?}` — `getOwners`, `getThreshold`, `VERSION`,
  `nonce` read on the Safe proxy itself (SafeL2 included) in one multicall.
  Returns `{ owners[], threshold, policy: "2-of-2", version, nonce }`; reverts
  surface as "is not a Safe".
- `dex_quote {chain?, sell_token, buy_token, amount, side?, from_address?,
  slippage?}` — swap cost forecasts, nothing executes. Providers: **CoW
  Protocol** (ethereum/gnosis/arbitrum/base; slugs `mainnet`, `xdai`,
  `arbitrum_one`, `base`; `sellAmountBeforeFee`/`buyAmount` depending on side;
  solver fee surfaced, native input quoted as wrapped with a note) with **LI.FI**
  fallback on every chain (aggregated route, `feeCosts`, `gasCosts`,
  `toAmountMin`, execution duration). Tokens are addresses or `native`;
  decimals/symbols are read on-chain and cached 1h. Quotes expire (`valid_to` /
  execution duration) — re-quote before executing.

Tests: `server/lib/protocols.test.ts` covers the ray→APY conversion, the
collateral bitmap, amount/address helpers, and dex quote normalization +
provider fallback with a mocked fetch (JSON-RPC + CoW/LiFi canned responses);
the on-chain paths were verified live against Arbitrum (Safe 2-of-2, Aave
positions with and without debt).

### Auth model (`server/auth.ts`, `server/config.ts`, `server/lib/workspace-auth.ts`)

- Google OAuth 2.0 with an **email allowlist** (the `NOTEBOOK_USERS` env var —
  `email:full`/`email:readonly` pairs; parsed into the `USERS` map in
  `config.ts`) →
  roles `readonly` or `full`. No self-service registration.
- `requireAuth` middleware guards all API routes; `requireFull` guards writes.
- **Unified OAuth**: *every* login requests Google profile/email **plus** the
  full Workspace scopes (`gmail.modify`, `calendar`, `drive`, `documents`,
  `spreadsheets`, `presentations`, `contacts`) with `accessType: 'offline'`. When
  Google returns a `refresh_token` (first authorization, or when `?reconnect=1`
  is passed to `/auth/google` to force `prompt: 'consent'`), the tokens are
  written **per user** to
  `server/data/workspace-auth/<email>/.google-workspace-mcp/{token,credentials}.json`
  and that user's `google-workspace` MCP instance is (re)started. Each user's
  Google account is therefore isolated — chats use the tokens of whoever is
  logged in. A user with no tokens yet must log in once with `?reconnect=1`.
- `app.set('trust proxy', 1)` is required so the dynamically-built OAuth
  callback URL (`callbackURL(req)`) sees `https` behind nginx.
- OAuth callback URL is built per-request from `req.protocol` + `req.get('host')`,
  not hardcoded — so the same server works on any domain.

### Chat persistence (`server/chats.ts`)

Chat sessions are stored as one JSON file each under
`server/data/chats/{bundleId}/{chatId}.json` (gitignored). The format is a flat
chronological `StoredEvent[]` timeline (not a message array) capturing user
messages, assistant messages, tool calls, applied edits (stored as `proposed`
events with `status: 'applied'`), and errors. Each event has a monotonic `seq`
number. Every turn's terminal state (completion, error, or abort) is marked by
a `turn_end` event — recovery polling waits for it (timelines recorded before
it existed fall back to "assistant message follows user message").

**The server is the source of truth for persistence.** The agentic chat loop
appends each event to the timeline as it happens via `appendEvent()` — the user
message at the start, tool calls as they execute, and the final assistant message
at completion. Persistence is chained through a single `Promise` per request
(`persistChain`) to avoid read-modify-write races between concurrent appends. The
client only reads back the timeline when loading a past chat; it does not persist.
This means progress survives client disconnects as long as the server loop keeps
running.

**Sessions are scoped per-user** via a `userId` field (the owner's email).
`listChats`/`loadChat`/`deleteChat` all take a `userId` and filter by ownership.
**Legacy chats created before this field existed have no `userId` and are
accessible to all users** — keep this in mind if you see chats you don't expect.

## Testing

Vitest is configured in `vitest.config.ts`, picking up `{src,server}/**/*.test.ts`
with a 10s timeout. Run with `npm test` (or `npm run test:watch`).

The suite focuses on **abort/streaming correctness and event ordering**, not on
the full HTTP route stack — tests stub `globalThis.fetch` with a fake streaming
`Response` and assert behavior:

- `server/lib/llm.test.ts` — `chatCompletionStream`: verifies the `AbortSignal`
  is forwarded to the upstream fetch, that content received before abort is
  preserved via `onDelta`, and that normal completion returns full content.
- `src/services/chat.test.ts` — `streamChat` (client-side SSE parser): verifies
  events received before abort are preserved, the signal reaches fetch, normal
  completion yields all events, and the generator terminates within 1s of abort.

When adding streaming/abort-related behavior, follow this pattern: mock fetch
with a `ReadableStream` that errors on abort (`controller.error(new DOMException(...))`)
and assert the preserved-prefix + prompt-termination invariants.

## Code Conventions

### Import extensions differ between frontend and server

This is a frequent source of confusion:

- **Frontend** (`src/`): imports use `.ts`/`.tsx` extensions
  (`from './types.ts'`) — enabled by `allowImportingTsExtensions` in
  `tsconfig.app.json`.
- **Server** (`server/`): imports use `.js` extensions
  (`from './config.js'`) even though the source files are `.ts` — Node ESM
  resolution requires the emitted extension. `erasableSyntaxOnly` is on.

Two separate ESLint blocks target `src/**` (browser globals) and `server/**`
(node globals) — see `eslint.config.js`.

### Express 5 splat routes

Route patterns like `/:bundleId/files/*path` produce `req.params.path` as an
**array** in Express 5 (not a string). `server/routes/files.ts` has a `getRelName`
helper that joins it. If you add new splat routes, handle the array form.

### Error handling pattern

Async route handlers wrap bodies in `try/catch` and call `next(err)`. The bundle
module throws a typed `BundleError` with a `code` field; routes map codes to
HTTP status. The chat SSE route has special two-phase error handling: if headers
aren't sent, delegate to Express's error handler; if already streaming, emit an
`error` event and close.

### Path safety

`resolveBundlePath()` in `server/bundles.ts` resolves a relative path against the
bundle root and rejects anything escaping it (`..` or absolute). Use it for all
file operations. Chat IDs are validated with `/[^a-z0-9-]/i` to prevent traversal
in the persistence layer.

## Configuration & Environment

`server/config.ts` reads from `process.env` directly — **no dotenv import**.
Production loads env via systemd `EnvironmentFile=.env` (per service file in
`~/.config/systemd/user/notebook.service`); for local dev, export them in your
shell or run with `--env-file=.env`. Variables (see `.env.example` for the full
annotated list):

- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` — OAuth (omit to disable login).
- `NOTEBOOK_USERS` — login allowlist, `email:role` pairs (`role` = `full` |
  `readonly`). Empty = nobody can log in.
- `SESSION_SECRET` — defaults to `dev-secret-change-me`.
- `PORT` — defaults to 3002.
- `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` / `LLM_MODELS_FILTER` — LLM
  endpoint config (defaults: local proxy at `127.0.0.1:3003/api/v1`,
  `glm-5.2`).
- `TIMEZONE` — IANA tz for the chat date stamp; defaults to the server's own.
- `SEARCH_PROXY_URL` / `SEARCH_API_KEY` — the inference proxy's
  search/scrape API (`/api/search`, `/api/scrape`), used by `web_search` and
  `web_fetch` first. Default host: `LLM_BASE_URL` with its version segment
  stripped; key defaults to `LLM_API_KEY` (LAN needs none).
- `EXA_API_KEY` / `TAVILY_API_KEY` / `TINYFISH_API_KEY` / `SERPER_API_KEY` —
  optional, direct web_search fallbacks (any one enables them).
- `BLOCKSCOUT_API_KEY` — optional Blockscout PRO key (`proapi_…`, free at
  dev.blockscout.com) used first by the wallet tools for every chain; without
  it only the keyless per-instance APIs are used (Cloudflare-gated on gnosis,
  base, arbitrum and polygon).
- `EVM_RPC_URL_<CHAIN>` — optional RPC override for the protocol tools
  (`aave_positions`, `safe_info`, token metadata), e.g.
  `EVM_RPC_URL_GNOSIS=https://…`. Default: keyless PublicNode endpoints.
- `DIGEST_TO` / `DIGEST_FROM` / `DIGEST_SMTP_HOST` / `DIGEST_SMTP_PORT` /
  `DIGEST_CRON` / `DIGEST_TZ` / `DIGEST_DISABLED` — daily digest email.
- `DEPLOY_DIR` — target directory for `scripts/deploy.mjs`.

`server/bundles.json` (gitignored) holds bundle registrations. It starts
empty; bundles are added through the Settings UI (any existing directory of
`.md` files). Registering a bundle seeds files it lacks, never overwriting
existing ones (`seedOkfSpec()`/`seedAgentsMd()` in `server/bundles.ts`;
templates embedded as TS strings in `server/lib/okf-template.ts` and
`server/lib/agents-template.ts` — deploy ships only compiled JS, never raw
`.md` assets): a canonical `OKF.md` spec, and a starter `AGENTS.md` that
interpolates the registered name/description and leaves TODO sections for
the owner (or the chat agent) to fill in.

## OKF Format

Bundles are directories of `.md` files with YAML frontmatter (`title`, `type`).
The file tree, LLM system prompt, and concept labels all read frontmatter via
`gray-matter`. See `OKF.md` in any bundle for the full spec.
