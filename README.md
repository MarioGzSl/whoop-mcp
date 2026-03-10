# whoop-mcp

Local MCP server for WHOOP. It runs over `stdio`, performs WHOOP OAuth against a localhost callback, stores tokens locally, refreshes them automatically when possible, and exposes tools for profile, sleep, recovery, cycles, workouts, body measurements, and a daily brief.

## What it exposes

- `whoop_auth_status`
- `whoop_connect`
- `whoop_disconnect`
- `whoop_profile`
- `whoop_body_measurement`
- `whoop_recoveries`
- `whoop_recovery_for_cycle`
- `whoop_sleeps`
- `whoop_sleep`
- `whoop_cycles`
- `whoop_cycle`
- `whoop_sleep_for_cycle`
- `whoop_workouts`
- `whoop_workout`
- `whoop_daily_brief`
- prompt: `whoop_coach_review`

## Requirements

- Node.js 20.11+
- A WHOOP developer app with:
  - `WHOOP_CLIENT_ID`
  - `WHOOP_CLIENT_SECRET`
  - a redirect URI that matches your local callback

Recommended redirect URI:

```text
http://127.0.0.1:8917/callback
```

That exact URI must be registered in your WHOOP app settings.

## Environment variables

Required:

```bash
export WHOOP_CLIENT_ID="..."
export WHOOP_CLIENT_SECRET="..."
```

Optional:

```bash
export WHOOP_REDIRECT_URI="http://127.0.0.1:8917/callback"
export WHOOP_MCP_TOKEN_PATH="$HOME/.config/whoop-mcp/session.json"
export WHOOP_MCP_AUTH_TIMEOUT_MS="300000"
export WHOOP_SCOPES="offline read:profile read:recovery read:sleep read:cycles read:workout read:body_measurement"
```

`offline` is important. Without it, WHOOP will not return a refresh token and you will need to reauthorize after access-token expiry.

## Install

```bash
npm install
npm run build
```

## Run locally

```bash
npm run start
```

Or during development:

```bash
npm run dev
```

## OAuth flow

1. Start the MCP server.
2. Call `whoop_connect`.
3. The tool opens the WHOOP authorization page on macOS by default.
4. Approve access in the browser.
5. WHOOP redirects to your local callback.
6. The server exchanges the code for tokens and stores them at `WHOOP_MCP_TOKEN_PATH`.

The token file is written with mode `600`.

## Example MCP client config

Exact config format depends on the MCP client. The command should point at the built server and include the WHOOP env vars.

Example shape:

```json
{
  "mcpServers": {
    "whoop": {
      "command": "node",
      "args": ["/absolute/path/to/whoop-mcp/dist/index.js"],
      "env": {
        "WHOOP_CLIENT_ID": "your-client-id",
        "WHOOP_CLIENT_SECRET": "your-client-secret",
        "WHOOP_REDIRECT_URI": "http://127.0.0.1:8917/callback"
      }
    }
  }
}
```

## Notes

- This server is intended for personal local use.
- It does not implement OAuth for the MCP server itself because local `stdio` servers do not need it.
- `whoop_disconnect` clears the local session. Remote revoke is best-effort.
- `whoop_daily_brief` is heuristic, not medical advice.
