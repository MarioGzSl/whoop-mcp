import type { WhoopMcpConfig } from './config.js';
import { assertWhoopCredentials } from './config.js';
import { authorizeViaLocalhost, refreshAccessToken } from './oauth.js';
import { SessionStore } from './storage.js';
import type {
  AuthStatus,
  DailyBrief,
  StoredSession,
  WhoopBodyMeasurement,
  WhoopCollectionResponse,
  WhoopCycle,
  WhoopProfile,
  WhoopRecovery,
  WhoopSleep,
  WhoopWorkout,
} from './types.js';

const WHOOP_API_BASE = 'https://api.prod.whoop.com/developer';
const EXPIRY_SKEW_MS = 60_000;

export class AuthenticationRequiredError extends Error {
  constructor(message = 'WHOOP authentication required. Run whoop_connect first.') {
    super(message);
    this.name = 'AuthenticationRequiredError';
  }
}

export class WhoopClient {
  constructor(
    private readonly config: WhoopMcpConfig,
    private readonly store: SessionStore,
  ) {}

  async getAuthStatus(): Promise<AuthStatus> {
    const session = await this.store.read();
    const now = Date.now();

    return {
      configured: Boolean(this.config.clientId && this.config.clientSecret),
      authenticated: Boolean(session && session.expiresAt > now),
      expires_at: session ? new Date(session.expiresAt).toISOString() : undefined,
      expires_in_seconds: session ? Math.max(0, Math.floor((session.expiresAt - now) / 1000)) : undefined,
      scopes: session?.scope || [],
      has_refresh_token: Boolean(session?.refreshToken),
      token_path: this.store.path,
      redirect_uri: this.config.redirectUri,
    };
  }

  async connect(options?: { openBrowser?: boolean; scopes?: string[] }) {
    assertWhoopCredentials(this.config);
    const result = await authorizeViaLocalhost(this.config, options);
    await this.store.write(result.session);
    return {
      authorization_url: result.authorizationUrl,
      expires_at: new Date(result.session.expiresAt).toISOString(),
      scopes: result.session.scope,
    };
  }

  async disconnect(revokeRemote = false) {
    const session = await this.store.read();
    if (revokeRemote && session) {
      try {
        await this.request('DELETE', '/v2/user/access');
      } catch {
        // Best effort revoke only.
      }
    }

    await this.store.clear();
  }

  async getProfile(): Promise<WhoopProfile> {
    return this.requestJson<WhoopProfile>('GET', '/v2/user/profile/basic');
  }

  async getBodyMeasurement(): Promise<WhoopBodyMeasurement> {
    return this.requestJson<WhoopBodyMeasurement>('GET', '/v2/user/measurement/body');
  }

  async getRecoveries(params?: QueryWindow): Promise<WhoopCollectionResponse<WhoopRecovery>> {
    return this.requestJson<WhoopCollectionResponse<WhoopRecovery>>('GET', '/v2/recovery', paramsToSearch(params));
  }

  async getRecoveryForCycle(cycleId: number): Promise<WhoopRecovery> {
    return this.requestJson<WhoopRecovery>('GET', `/v2/cycle/${cycleId}/recovery`);
  }

  async getSleeps(params?: QueryWindow): Promise<WhoopCollectionResponse<WhoopSleep>> {
    return this.requestJson<WhoopCollectionResponse<WhoopSleep>>('GET', '/v2/activity/sleep', paramsToSearch(params));
  }

  async getSleepById(sleepId: string): Promise<WhoopSleep> {
    return this.requestJson<WhoopSleep>('GET', `/v2/activity/sleep/${sleepId}`);
  }

  async getCycles(params?: QueryWindow): Promise<WhoopCollectionResponse<WhoopCycle>> {
    return this.requestJson<WhoopCollectionResponse<WhoopCycle>>('GET', '/v2/cycle', paramsToSearch(params));
  }

  async getCycleById(cycleId: number): Promise<WhoopCycle> {
    return this.requestJson<WhoopCycle>('GET', `/v2/cycle/${cycleId}`);
  }

  async getSleepForCycle(cycleId: number): Promise<WhoopSleep> {
    return this.requestJson<WhoopSleep>('GET', `/v2/cycle/${cycleId}/sleep`);
  }

  async getWorkouts(params?: QueryWindow): Promise<WhoopCollectionResponse<WhoopWorkout>> {
    return this.requestJson<WhoopCollectionResponse<WhoopWorkout>>('GET', '/v2/activity/workout', paramsToSearch(params));
  }

  async getWorkoutById(workoutId: string): Promise<WhoopWorkout> {
    return this.requestJson<WhoopWorkout>('GET', `/v2/activity/workout/${workoutId}`);
  }

  async getDailyBrief(days = 14): Promise<DailyBrief> {
    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
    const params = {
      start: start.toISOString(),
      end: end.toISOString(),
      limit: Math.min(Math.max(days, 1), 25),
    };

    const [recoveries, sleeps, cycles, workouts] = await Promise.all([
      this.getRecoveries(params),
      this.getSleeps(params),
      this.getCycles(params),
      this.getWorkouts(params),
    ]);

    return buildDailyBrief({
      recoveries: recoveries.records,
      sleeps: sleeps.records,
      cycles: cycles.records,
      workouts: workouts.records,
    });
  }

  private async getUsableSession(): Promise<StoredSession> {
    const session = await this.store.read();
    if (!session) {
      throw new AuthenticationRequiredError();
    }

    if (session.expiresAt - Date.now() > EXPIRY_SKEW_MS) {
      return session;
    }

    if (!session.refreshToken) {
      throw new AuthenticationRequiredError('WHOOP session expired and no refresh token is available. Reconnect with offline scope.');
    }

    const refreshed = await refreshAccessToken(this.config, session.refreshToken, session.scope);
    await this.store.write(refreshed);
    return refreshed;
  }

  private async requestJson<T>(method: string, pathname: string, search?: URLSearchParams): Promise<T> {
    const response = await this.request(method, pathname, search);
    const raw = await response.text();

    try {
      return (raw ? JSON.parse(raw) : {}) as T;
    } catch {
      throw new Error(`WHOOP returned non-JSON data for ${pathname}`);
    }
  }

  private async request(method: string, pathname: string, search?: URLSearchParams, retry = true): Promise<Response> {
    assertWhoopCredentials(this.config);
    const session = await this.getUsableSession();
    const url = new URL(`${WHOOP_API_BASE}${pathname}`);
    if (search) {
      url.search = search.toString();
    }

    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: 'application/json',
      },
    });

    if (response.status === 401 && retry && session.refreshToken) {
      const refreshed = await refreshAccessToken(this.config, session.refreshToken, session.scope);
      await this.store.write(refreshed);
      return this.request(method, pathname, search, false);
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      throw new Error(raw || `WHOOP request failed (${response.status} ${response.statusText})`);
    }

    return response;
  }
}

export interface QueryWindow {
  start?: string;
  end?: string;
  limit?: number;
  nextToken?: string;
}

function paramsToSearch(params?: QueryWindow): URLSearchParams | undefined {
  if (!params) {
    return undefined;
  }

  const search = new URLSearchParams();
  if (params.start) search.set('start', params.start);
  if (params.end) search.set('end', params.end);
  if (params.limit != null) search.set('limit', String(params.limit));
  if (params.nextToken) search.set('nextToken', params.nextToken);
  return search;
}

function buildDailyBrief(input: {
  recoveries: WhoopRecovery[];
  sleeps: WhoopSleep[];
  cycles: WhoopCycle[];
  workouts: WhoopWorkout[];
}): DailyBrief {
  const recoveries = [...input.recoveries]
    .filter((item) => item.score_state === 'SCORED' && item.score)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const sleeps = [...input.sleeps]
    .filter((item) => !item.nap && item.score_state === 'SCORED' && item.score)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const cycles = [...input.cycles]
    .filter((item) => item.score_state === 'SCORED' && item.score)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const workouts = [...input.workouts]
    .filter((item) => item.score_state === 'SCORED' && item.score)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));

  const latestRecovery = recoveries.at(-1);
  const latestSleep = sleeps.at(-1);
  const latestCycle = cycles.at(-1);
  const recentWorkouts = workouts.filter((item) => Date.now() - Date.parse(item.start) <= 3 * 24 * 60 * 60 * 1000);
  const doingWell: string[] = [];
  const doingPoorly: string[] = [];
  const priorities: string[] = [];
  const evidence: string[] = [];

  if (!latestRecovery || !latestSleep || !latestCycle) {
    return {
      generated_at: new Date().toISOString(),
      status: 'maintain',
      readiness_score: 50,
      summary: 'Not enough scored WHOOP data yet to build a reliable daily brief.',
      doing_well: doingWell,
      doing_poorly: doingPoorly,
      priorities: ['Collect at least one scored sleep, recovery, and cycle.'],
      evidence: ['WHOOP data was missing or still pending score for one or more core datasets.'],
    };
  }

  const priorRecoveries = recoveries.slice(-8, -1).map((item) => item.score!.recovery_score);
  const priorHrv = recoveries.slice(-8, -1).map((item) => item.score!.hrv_rmssd_milli);
  const priorRhr = recoveries.slice(-8, -1).map((item) => item.score!.resting_heart_rate);
  const baselineRecovery = average(priorRecoveries) ?? latestRecovery.score!.recovery_score;
  const baselineHrv = average(priorHrv) ?? latestRecovery.score!.hrv_rmssd_milli;
  const baselineRhr = average(priorRhr) ?? latestRecovery.score!.resting_heart_rate;
  const sleepScore = latestSleep.score!.sleep_performance_percentage ?? 70;
  const efficiency = latestSleep.score!.sleep_efficiency_percentage ?? 85;
  const recovery = latestRecovery.score!.recovery_score;
  const hrv = latestRecovery.score!.hrv_rmssd_milli;
  const rhr = latestRecovery.score!.resting_heart_rate;
  const strain = latestCycle.score!.strain;
  const workoutStrain = recentWorkouts.reduce((sum, item) => sum + (item.score?.strain || 0), 0);
  const readiness = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        recovery * 0.45 +
          sleepScore * 0.25 +
          efficiency * 0.1 +
          clamp(((hrv - baselineHrv) / Math.max(baselineHrv, 1)) * 100 + 50, 0, 100) * 0.1 +
          clamp((baselineRhr - rhr) * 5 + 50, 0, 100) * 0.1,
      ),
    ),
  );

  if (recovery >= 67) {
    doingWell.push(`Recovery is strong at ${Math.round(recovery)}%.`);
  } else if (recovery < 34) {
    doingPoorly.push(`Recovery is low at ${Math.round(recovery)}%.`);
  }

  if (sleepScore >= 85) {
    doingWell.push(`Sleep performance is solid at ${Math.round(sleepScore)}%.`);
  } else if (sleepScore < 70) {
    doingPoorly.push(`Sleep performance is lagging at ${Math.round(sleepScore)}%.`);
  }

  if (efficiency >= 90) {
    doingWell.push(`Sleep efficiency is high at ${Math.round(efficiency)}%.`);
  } else if (efficiency < 80) {
    doingPoorly.push(`Sleep efficiency dropped to ${Math.round(efficiency)}%.`);
  }

  if (hrv >= baselineHrv) {
    doingWell.push(`HRV is at or above your recent baseline (${Math.round(hrv)} vs ${Math.round(baselineHrv)} ms).`);
  } else if (hrv < baselineHrv * 0.9) {
    doingPoorly.push(`HRV is materially below baseline (${Math.round(hrv)} vs ${Math.round(baselineHrv)} ms).`);
  }

  if (rhr <= baselineRhr) {
    doingWell.push(`Resting heart rate is at or below baseline (${Math.round(rhr)} vs ${Math.round(baselineRhr)} bpm).`);
  } else if (rhr >= baselineRhr + 3) {
    doingPoorly.push(`Resting heart rate is elevated (${Math.round(rhr)} vs ${Math.round(baselineRhr)} bpm baseline).`);
  }

  if (strain >= 16 && recovery < 50) {
    doingPoorly.push(`Yesterday's strain was high (${strain.toFixed(1)}) relative to your recovery.`);
  } else if (strain >= 10 && recovery >= 67) {
    doingWell.push(`You handled meaningful strain (${strain.toFixed(1)}) without compromising recovery.`);
  }

  if (recentWorkouts.length > 0) {
    evidence.push(
      `Recent workouts: ${recentWorkouts
        .slice(-3)
        .map((item) => `${item.sport_name} ${item.score?.strain?.toFixed(1) ?? 'n/a'}`)
        .join(', ')}.`,
    );
  }

  let status: DailyBrief['status'] = 'maintain';
  if (readiness >= 75 && recovery >= 67 && sleepScore >= 80) {
    status = 'push';
  } else if (readiness < 55 || recovery < 40 || sleepScore < 70) {
    status = 'recover';
  }

  if (status === 'push') {
    priorities.push('Good day for a hard session or cognitively demanding work.');
  }
  if (status === 'maintain') {
    priorities.push('Keep training moderate and protect tonight’s sleep window.');
  }
  if (status === 'recover') {
    priorities.push('Bias toward recovery today: easier training, earlier shutdown, and extra sleep.');
  }

  if (doingPoorly.some((item) => item.includes('Sleep'))) {
    priorities.push('Fix sleep quantity or efficiency before adding more load.');
  }
  if (doingPoorly.some((item) => item.includes('HRV')) || doingPoorly.some((item) => item.includes('Resting heart rate'))) {
    priorities.push('Watch for stress, illness, alcohol, or accumulated fatigue signals.');
  }
  if (doingPoorly.length === 0) {
    priorities.push('You are sustaining a good balance across recovery, sleep, and strain.');
  }

  evidence.push(`Recovery ${Math.round(recovery)}% vs recent baseline ${Math.round(baselineRecovery)}%.`);
  evidence.push(`Sleep performance ${Math.round(sleepScore)}%, efficiency ${Math.round(efficiency)}%.`);
  evidence.push(`HRV ${Math.round(hrv)} ms, resting HR ${Math.round(rhr)} bpm.`);
  evidence.push(`Latest day strain ${strain.toFixed(1)}, recent workout strain total ${workoutStrain.toFixed(1)}.`);

  const summary =
    status === 'push'
      ? 'Your current signals support a higher-load day. Recovery, sleep, and cardiac markers are aligned.'
      : status === 'recover'
        ? 'Your current signals point toward under-recovery. Pull intensity down and focus on restoring sleep and baseline metrics.'
        : 'Your signals are mixed but stable. This looks like a good day to maintain, not force.';

  return {
    generated_at: new Date().toISOString(),
    status,
    readiness_score: readiness,
    summary,
    doing_well: unique(doingWell),
    doing_poorly: unique(doingPoorly),
    priorities: unique(priorities),
    evidence: unique(evidence),
  };
}

function average(values: number[]): number | null {
  if (!values.length) {
    return null;
  }

  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

