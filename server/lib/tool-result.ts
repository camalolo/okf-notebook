/**
 * Shaping of tool results before they reach the LLM context.
 *
 * Tool results are persisted in the chat timeline and replayed to the model:
 *   - as `tool` messages during the agentic loop (chat.ts, bundle-agent.ts),
 *   - after an interrupted turn, by `buildResumeMessages` (resume.ts).
 *
 * File-editing results carry the full before/after file contents so the UI
 * can render its diff card (persisted as the separate `proposed` event). Those
 * contents must never enter the model context: a one-line edit in a 300 KB
 * file would otherwise return ~2× the whole file as JSON, and every later LLM
 * call in the turn re-sends it again — a single turn could burn a million
 * prompt tokens (observed in the "buying-a-new-pc" log.md session, 2026-12-30).
 *
 * Anything left is capped so no single tool result (MCP, git_diff, …) can
 * dominate the context either.
 */

export const MAX_TOOL_TEXT_CHARS = 60_000;

/** Cap a tool text output, appending a truncation note with a usage hint. */
export function capToolText(
  text: string,
  hint = 'Request a narrower page range with `pages`, or call this tool for specific pages.',
): { text: string; truncated: boolean } {
  if (text.length <= MAX_TOOL_TEXT_CHARS) return { text, truncated: false };
  return {
    text:
      text.slice(0, MAX_TOOL_TEXT_CHARS) +
      `\n\n[… truncated: ${text.length - MAX_TOOL_TEXT_CHARS} more characters. ${hint}]`,
    truncated: true,
  };
}

/**
 * Remove UI-only full-file contents from a write-tool result object, leaving
 * the compact fields ({ applied/undone/deleted, path, diff }).
 */
export function stripToolResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  const isWrite = r.applied === true || r.undone === true || r.deleted === true;
  if (!isWrite) return result;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === 'oldContent' || k === 'newContent' || k === 'content') continue;
    out[k] = v;
  }
  return out;
}

/**
 * Serialize a tool result as the content of an LLM `tool` message:
 * full-file write fields stripped, and the JSON capped at MAX_TOOL_TEXT_CHARS.
 */
export function toolResultForLlm(result: unknown): string {
  const json = JSON.stringify(stripToolResult(result)) ?? '';
  return capToolText(
    json,
    'The result was too large for the context — request a narrower view (e.g. offset/limit for read_file, a specific path for git_diff) or a more targeted query.',
  ).text;
}
