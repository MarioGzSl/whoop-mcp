import { homedir } from 'node:os';
import path from 'node:path';

export interface WhoopMcpConfig {
  clientId?: string;
  clientSecret?: string;
  redirectUri: string;
  tokenPath: string;
  authTimeoutMs: number;
  defaultScopes: string[];
}

const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:8917/callback';
const DEFAULT_TOKEN_PATH = path.join(homedir(), '.config', 'whoop-mcp', 'session.json');
const DEFAULT_SCOPES = [
  'offline',
  'read:profile',
  'read:recovery',
  'read:sleep',
  'read:cycles',
  'read:workout',
  'read:body_measurement',
];

function parseTimeoutMs(raw: string | undefined): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return 5 * 60 * 1000;
  }

  return value;
}

export function getConfig(): WhoopMcpConfig {
  return {
    clientId: process.env.WHOOP_CLIENT_ID,
    clientSecret: process.env.WHOOP_CLIENT_SECRET,
    redirectUri: process.env.WHOOP_REDIRECT_URI || DEFAULT_REDIRECT_URI,
    tokenPath: process.env.WHOOP_MCP_TOKEN_PATH || DEFAULT_TOKEN_PATH,
    authTimeoutMs: parseTimeoutMs(process.env.WHOOP_MCP_AUTH_TIMEOUT_MS),
    defaultScopes: process.env.WHOOP_SCOPES
      ? process.env.WHOOP_SCOPES.split(/[,\s]+/).filter(Boolean)
      : DEFAULT_SCOPES,
  };
}

export function assertWhoopCredentials(config: WhoopMcpConfig): asserts config is WhoopMcpConfig & {
  clientId: string;
  clientSecret: string;
} {
  if (!config.clientId || !config.clientSecret) {
    throw new Error('Missing WHOOP_CLIENT_ID or WHOOP_CLIENT_SECRET');
  }
}

