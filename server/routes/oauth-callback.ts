/**
 * OAuth redirect target for the google-workspace MCP server (vendored fork).
 *
 * The fork resolves its auth files from GOOGLE_WORKSPACE_MCP_AUTH_DIR (see
 * .env / the env block on the "google-workspace" server in
 * server/data/mcps.json) and builds consent URLs that redirect to
 * <GOOGLE_WORKSPACE_MCP_PUBLIC_URL>/oauth/google/callback — this endpoint.
 * Google redirects the user's browser here after consent; the authorization
 * code is handed to the MCP child process through auth-code.json in the MCP
 * auth directory (consumed and cleared by the fork on the next gw_ tool call).
 *
 * No auth middleware: the redirect arrives from Google with no server
 * credentials, and the endpoint only persists a short-lived single-use code
 * that only the OAuth client defined in the auth dir can exchange.
 * (Reference: opencode .../handlers/oauth-callback.ts.)
 */

import type { Request, RequestHandler, Response } from 'express';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Same resolution order as the fork's authDir(): env override, then default. */
function authDir(): string {
  return (
    process.env.GOOGLE_WORKSPACE_MCP_AUTH_DIR ||
    path.join(os.homedir(), '.google-workspace-mcp')
  );
}

function page(ok: boolean, message: string): string {
  const heading = ok
    ? 'Google Workspace MCP'
    : 'Google Workspace MCP — authorization failed';
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${heading}</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; color: #1a1a1a;">
<h2>${heading}</h2>
<p style="${ok ? '' : 'color: #b3261e;'}">${message}</p>
</body>
</html>`;
}

/** GET /oauth/google/callback — public (see module header). */
export const oauthCallbackHandler: RequestHandler = (req: Request, res: Response) => {
  const code = typeof req.query.code === 'string' ? req.query.code : undefined;
  if (!code) {
    const reason =
      typeof req.query.error === 'string' ? req.query.error : 'missing code parameter';
    console.warn(`[oauth-callback] authorization failed: ${reason}`);
    res
      .status(400)
      .type('html')
      .send(
        page(
          false,
          `Authorization failed: ${reason}. Close this tab and retry the request in your session.`,
        ),
      );
    return;
  }
  const dir = authDir();
  fs
    .mkdir(dir, { recursive: true, mode: 0o700 })
    .then(() =>
      fs.writeFile(
        path.join(dir, 'auth-code.json'),
        JSON.stringify({ code, received_at: Date.now() }, null, 2),
        { mode: 0o600 },
      ),
    )
    .then(() => {
      console.log(`[oauth-callback] authorization code received → ${dir}`);
      res
        .status(200)
        .type('html')
        .send(
          page(
            true,
            'Authorization received. You can close this tab and return to your session — retry the request and it will complete.',
          ),
        );
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[oauth-callback] failed to write auth code: ${msg}`);
      res
        .status(500)
        .type('html')
        .send(page(false, 'Could not store the authorization code — check the server logs.'));
    });
};
