#!/usr/bin/env node

import * as z from 'zod/v4';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { getConfig } from './config.js';
import { SessionStore } from './storage.js';
import { AuthenticationRequiredError, WhoopClient } from './whoop.js';

const config = getConfig();
const store = new SessionStore(config.tokenPath);
const whoop = new WhoopClient(config, store);

const server = new McpServer(
  {
    name: 'whoop-mcp',
    version: '0.1.0',
  },
  {
    capabilities: {
      logging: {},
    },
  },
);

interface WindowArgs {
  start?: string;
  end?: string;
  limit?: number;
  nextToken?: string;
}

function asText(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

function toolResult<T extends object>(data: T, summary?: string): CallToolResult {
  return {
    content: [
      {
        type: 'text' as const,
        text: summary ? `${summary}\n\n${asText(data)}` : asText(data),
      },
    ],
    structuredContent: data as Record<string, unknown>,
  };
}

function wrapTool<TArgs>(handler: (args: TArgs) => Promise<CallToolResult>) {
  return async (args: TArgs): Promise<CallToolResult> => {
    try {
      return await handler(args);
    } catch (error) {
      const message = error instanceof AuthenticationRequiredError || error instanceof Error
        ? error.message
        : 'Unknown error';

      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: message,
          },
        ],
      };
    }
  };
}

const optionalWindow = {
  start: z.string().optional().describe('ISO datetime inclusive lower bound'),
  end: z.string().optional().describe('ISO datetime exclusive upper bound'),
  limit: z.number().int().min(1).max(25).optional().describe('Page size, WHOOP max 25'),
  nextToken: z.string().optional().describe('WHOOP pagination token from a previous response'),
};

server.registerTool(
  'whoop_auth_status',
  {
    description: 'Inspect WHOOP authentication status, token expiry, scopes, and local token path.',
  },
  wrapTool(async () => toolResult(await whoop.getAuthStatus(), 'WHOOP auth status')),
);

server.registerTool(
  'whoop_connect',
  {
    description: 'Complete WHOOP OAuth locally via a browser and store access + refresh tokens.',
    inputSchema: {
      openBrowser: z.boolean().optional().describe('Open the authorization URL automatically on macOS. Defaults to true.'),
    },
  },
  wrapTool(async ({ openBrowser }: { openBrowser?: boolean }) => {
    const result = await whoop.connect({ openBrowser });
    return toolResult(
      result,
      'WHOOP authorization completed. Tokens are now stored locally.',
    );
  }),
);

server.registerTool(
  'whoop_disconnect',
  {
    description: 'Clear the locally stored WHOOP session. Optionally revoke WHOOP access remotely too.',
    inputSchema: {
      revokeRemote: z.boolean().optional().describe('Also revoke WHOOP app access remotely. Defaults to false.'),
    },
  },
  wrapTool(async ({ revokeRemote }: { revokeRemote?: boolean }) => {
    await whoop.disconnect(Boolean(revokeRemote));
    return toolResult({ revoked_remote: Boolean(revokeRemote) }, 'WHOOP session cleared.');
  }),
);

server.registerTool(
  'whoop_profile',
  {
    description: 'Fetch the authenticated WHOOP user basic profile.',
  },
  wrapTool(async () => toolResult(await whoop.getProfile(), 'WHOOP basic profile')),
);

server.registerTool(
  'whoop_body_measurement',
  {
    description: 'Fetch WHOOP body measurements such as height, weight, and max heart rate.',
  },
  wrapTool(async () => toolResult(await whoop.getBodyMeasurement(), 'WHOOP body measurements')),
);

server.registerTool(
  'whoop_recoveries',
  {
    description: 'Fetch WHOOP recovery records.',
    inputSchema: optionalWindow,
  },
  wrapTool(async (args: WindowArgs) => toolResult(await whoop.getRecoveries(args), 'WHOOP recoveries')),
);

server.registerTool(
  'whoop_recovery_for_cycle',
  {
    description: 'Fetch the WHOOP recovery associated with a specific cycle.',
    inputSchema: {
      cycleId: z.number().int().describe('WHOOP cycle ID'),
    },
  },
  wrapTool(async ({ cycleId }: { cycleId: number }) => toolResult(await whoop.getRecoveryForCycle(cycleId), 'WHOOP recovery for cycle')),
);

server.registerTool(
  'whoop_sleeps',
  {
    description: 'Fetch WHOOP sleep records.',
    inputSchema: optionalWindow,
  },
  wrapTool(async (args: WindowArgs) => toolResult(await whoop.getSleeps(args), 'WHOOP sleeps')),
);

server.registerTool(
  'whoop_sleep',
  {
    description: 'Fetch a WHOOP sleep record by UUID.',
    inputSchema: {
      sleepId: z.string().describe('WHOOP sleep UUID'),
    },
  },
  wrapTool(async ({ sleepId }: { sleepId: string }) => toolResult(await whoop.getSleepById(sleepId), 'WHOOP sleep record')),
);

server.registerTool(
  'whoop_cycles',
  {
    description: 'Fetch WHOOP cycle records.',
    inputSchema: optionalWindow,
  },
  wrapTool(async (args: WindowArgs) => toolResult(await whoop.getCycles(args), 'WHOOP cycles')),
);

server.registerTool(
  'whoop_cycle',
  {
    description: 'Fetch a WHOOP cycle by ID.',
    inputSchema: {
      cycleId: z.number().int().describe('WHOOP cycle ID'),
    },
  },
  wrapTool(async ({ cycleId }: { cycleId: number }) => toolResult(await whoop.getCycleById(cycleId), 'WHOOP cycle')),
);

server.registerTool(
  'whoop_sleep_for_cycle',
  {
    description: 'Fetch the WHOOP sleep associated with a specific cycle.',
    inputSchema: {
      cycleId: z.number().int().describe('WHOOP cycle ID'),
    },
  },
  wrapTool(async ({ cycleId }: { cycleId: number }) => toolResult(await whoop.getSleepForCycle(cycleId), 'WHOOP sleep for cycle')),
);

server.registerTool(
  'whoop_workouts',
  {
    description: 'Fetch WHOOP workouts.',
    inputSchema: optionalWindow,
  },
  wrapTool(async (args: WindowArgs) => toolResult(await whoop.getWorkouts(args), 'WHOOP workouts')),
);

server.registerTool(
  'whoop_workout',
  {
    description: 'Fetch a WHOOP workout by UUID.',
    inputSchema: {
      workoutId: z.string().describe('WHOOP workout UUID'),
    },
  },
  wrapTool(async ({ workoutId }: { workoutId: string }) => toolResult(await whoop.getWorkoutById(workoutId), 'WHOOP workout')),
);

server.registerTool(
  'whoop_daily_brief',
  {
    description: 'Generate a practical daily health brief from recent WHOOP recovery, sleep, cycles, and workouts.',
    inputSchema: {
      days: z.number().int().min(3).max(25).optional().describe('How many recent days to inspect. Defaults to 14.'),
    },
  },
  wrapTool(async ({ days }: { days?: number }) => toolResult(await whoop.getDailyBrief(days ?? 14), 'WHOOP daily brief')),
);

server.registerPrompt(
  'whoop_coach_review',
  {
    description: 'Prompt template to analyze WHOOP data and give behavioral coaching.',
    argsSchema: {
      focus: z.string().optional().describe('Optional focus such as sleep, training load, or recovery'),
    },
  },
  async ({ focus }) => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Use whoop_daily_brief, whoop_recoveries, whoop_sleeps, whoop_cycles, and whoop_workouts to analyze my current health status${focus ? ` with a focus on ${focus}` : ''}. Tell me what I am doing well, what I am doing poorly, and what I should change first.`,
        },
      },
    ],
  }),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('whoop-mcp running on stdio');
}

main().catch((error) => {
  console.error('whoop-mcp failed to start', error);
  process.exit(1);
});
