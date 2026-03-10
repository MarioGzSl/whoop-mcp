import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import type { WhoopMcpConfig } from './config.js';
import { assertWhoopCredentials } from './config.js';
import type { OAuthTokenResponse, StoredSession } from './types.js';

const execFileAsync = promisify(execFile);
const WHOOP_AUTH_URL = 'https://api.prod.whoop.com/oauth/oauth2/auth';
const WHOOP_TOKEN_URL = 'https://api.prod.whoop.com/oauth/oauth2/token';

function parseTokenResponse(data: OAuthTokenResponse, fallbackRefreshToken?: string): StoredSession {
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || fallbackRefreshToken,
    expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope.split(/\s+/).filter(Boolean),
    tokenType: data.token_type,
    createdAt: Date.now(),
  };
}

async function readJsonOrThrow(response: Response): Promise<unknown> {
  const raw = await response.text();

  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    if (!response.ok) {
      throw new Error(raw || `WHOOP returned HTTP ${response.status}`);
    }

    return {};
  }
}

export async function exchangeAuthorizationCode(
  config: WhoopMcpConfig,
  code: string,
): Promise<StoredSession> {
  assertWhoopCredentials(config);

  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
  });

  const response = await fetch(WHOOP_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: params.toString(),
  });

  const payload = await readJsonOrThrow(response);
  if (!response.ok) {
    const error = payload as { error?: string; error_description?: string };
    throw new Error(error.error_description || error.error || `WHOOP token exchange failed with ${response.status}`);
  }

  return parseTokenResponse(payload as OAuthTokenResponse);
}

export async function refreshAccessToken(
  config: WhoopMcpConfig,
  refreshToken: string,
  scope: string[],
): Promise<StoredSession> {
  assertWhoopCredentials(config);

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    scope: scope.join(' '),
  });

  const response = await fetch(WHOOP_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: params.toString(),
  });

  const payload = await readJsonOrThrow(response);
  if (!response.ok) {
    const error = payload as { error?: string; error_description?: string };
    throw new Error(error.error_description || error.error || `WHOOP token refresh failed with ${response.status}`);
  }

  return parseTokenResponse(payload as OAuthTokenResponse, refreshToken);
}

export function buildAuthorizationUrl(config: WhoopMcpConfig, state: string, scopes: string[]): string {
  assertWhoopCredentials(config);

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    state,
  });

  return `${WHOOP_AUTH_URL}?${params.toString()}`;
}

async function maybeOpenBrowser(url: string): Promise<void> {
  if (process.platform !== 'darwin') {
    return;
  }

  try {
    await execFileAsync('open', [url]);
  } catch {
    // Browser open is convenience only.
  }
}

export async function authorizeViaLocalhost(
  config: WhoopMcpConfig,
  options?: {
    openBrowser?: boolean;
    scopes?: string[];
  },
): Promise<{ session: StoredSession; authorizationUrl: string }> {
  assertWhoopCredentials(config);

  const redirectUrl = new URL(config.redirectUri);
  if (redirectUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(redirectUrl.hostname)) {
    throw new Error('WHOOP_REDIRECT_URI must point to localhost or 127.0.0.1 for this local MCP server');
  }

  const state = randomUUID();
  const scopes = options?.scopes?.length ? options.scopes : config.defaultScopes;
  const authorizationUrl = buildAuthorizationUrl(config, state, scopes);
  const timeoutMs = config.authTimeoutMs;

  const result = await new Promise<{ code: string }>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', config.redirectUri);

      if (reqUrl.pathname !== redirectUrl.pathname) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }

      const errorParam = reqUrl.searchParams.get('error');
      const code = reqUrl.searchParams.get('code');
      const returnedState = reqUrl.searchParams.get('state');

      if (errorParam) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>WHOOP authorization failed</h1><p>You can close this tab.</p>');
        cleanup();
        reject(new Error(`WHOOP authorization failed: ${errorParam}`));
        return;
      }

      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Missing authorization code</h1><p>You can close this tab.</p>');
        cleanup();
        reject(new Error('WHOOP did not return an authorization code'));
        return;
      }

      if (returnedState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>State mismatch</h1><p>You can close this tab.</p>');
        cleanup();
        reject(new Error('WHOOP OAuth state mismatch'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>WHOOP connected</h1><p>You can close this tab and return to Codex.</p>');
      cleanup();
      resolve({ code });
    });

    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for WHOOP OAuth callback after ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timeout);
      void new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    };

    server.on('error', (error) => {
      cleanup();
      reject(error);
    });

    server.listen(Number(redirectUrl.port || '80'), redirectUrl.hostname, async () => {
      if (options?.openBrowser !== false) {
        await maybeOpenBrowser(authorizationUrl);
      }
    });
  });

  const session = await exchangeAuthorizationCode(config, result.code);
  return { session, authorizationUrl };
}
