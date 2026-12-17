import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { fail, failureOf, retryAfterMs, SWITCH_HINT } from "./failure.js";
import { log } from "./logger.js";
import { apiUrl, type Transport } from "./api-transport.js";

export const APP_USER_AGENT = "Alza/2026.21.0 (Android)";
const AUTHORITY = "https://identity.alza.cz";
const CLIENT_ID = "alza_Android";
// The Android app's embedded client secret, as published by the upstream
// community fork (decoded from the APK). Alza can rotate it with an app release.
const CLIENT_SECRET = "ZRtjXCjaYFmUbGNvbTK25uctj4nQRT6a";
const SCOPE = "email openid profile alza offline_access";
const REFRESH_MARGIN_MS = 60_000;
const TOKEN_TIMEOUT_MS = 30_000;
const SESSION_FILE = "api-session.json";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const userIdSchema = z.string().regex(/^\d+$/);
const sessionSchema = z.object({
  version: z.literal(1), generation: z.string().uuid(), expectedUserId: userIdSchema, visitorId: z.string().uuid(),
  accessToken: z.string().min(1), refreshToken: z.string().min(1), signedInAt: z.string(),
});
type StoredSession = z.infer<typeof sessionSchema>;
const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional() });
type Tokens = z.infer<typeof tokenSchema>;
const claimsSchema = z.object({ sub: userIdSchema, exp: z.number() });
const deviceSchema = z.object({ device_code: z.string().min(1), user_code: z.string().min(1), verification_uri_complete: z.string().min(1), expires_in: z.number().positive(), interval: z.number().positive().default(5) });
export interface DeviceLogin { url: string; userCode: string; deviceCode: string; expiresAt: number; intervalMs: number }

function claims(token: string): z.infer<typeof claimsSchema> {
  try { return claimsSchema.parse(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString())); }
  catch { return fail("SCHEMA_CHANGED", `Alza issued an access token without readable claims. ${SWITCH_HINT}`); }
}

interface IdentityAnswer { status: number; headers: Record<string, string>; json: unknown; error: unknown }
async function identityRequest(transport: Transport, path: string, body: Record<string, string>, signal?: AbortSignal): Promise<IdentityAnswer> {
  const response = await transport.request(`${AUTHORITY}${path}`, {
    method: "POST", timeoutMs: TOKEN_TIMEOUT_MS, signal, body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...body }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": APP_USER_AGENT, "x-correlation-id": randomUUID() },
  });
  let json: unknown;
  try { json = JSON.parse(response.body); } catch { json = null; }
  return { status: response.status, headers: response.headers, json, error: (json as { error?: unknown } | null)?.error };
}
/** Classifies rejections: an expired grant needs a new login; a rejected client means Alza changed the app credentials. */
function accepted<T extends z.ZodType>(schema: T, { status, headers, json, error }: IdentityAnswer): z.infer<T> {
  if (status === 400 && error === "invalid_grant") fail("AUTH_REQUIRED", "The Alza session expired or was revoked.", { upstream_status: 400 });
  if (error === "invalid_client" || error === "unauthorized_client") fail("API_CLIENT_REJECTED", `Alza rejected the app's OAuth client. ${SWITCH_HINT}`, { upstream_status: status });
  if (status === 403) fail("API_BLOCKED", `Alza's bot protection blocked the sign-in service. ${SWITCH_HINT}`, { upstream_status: 403 });
  if (status === 429) fail("RATE_LIMITED", "Alza rate limited its sign-in service.", { retryable: true, retry_after_ms: retryAfterMs(headers["retry-after"]), upstream_status: 429 });
  if (status !== 200) fail("UPSTREAM_ERROR", `Alza's sign-in service returned HTTP ${status}.`, { upstream_status: status, retryable: status >= 500 });
  const parsed = schema.safeParse(json);
  if (!parsed.success) fail("SCHEMA_CHANGED", `Alza's sign-in response changed shape. ${SWITCH_HINT}`);
  return parsed.data;
}
async function tokenRequest(transport: Transport, body: Record<string, string>): Promise<Tokens> {
  return accepted(tokenSchema, await identityRequest(transport, "/connect/token", body));
}

/** Requests a link the user can approve on any device. */
export async function startDeviceLogin(transport: Transport, signal: AbortSignal): Promise<DeviceLogin> {
  const device = accepted(deviceSchema, await identityRequest(transport, "/connect/deviceauthorization", { scope: SCOPE }, signal));
  return { url: apiUrl(device.verification_uri_complete).href, userCode: device.user_code, deviceCode: device.device_code, expiresAt: Date.now() + device.expires_in * 1000, intervalMs: device.interval * 1000 };
}
/** Asks once whether the user approved the link. */
export async function pollDeviceLogin(transport: Transport, login: DeviceLogin, signal: AbortSignal): Promise<Tokens | "authorization_pending" | "slow_down" | "expired_token"> {
  const answer = await identityRequest(transport, "/connect/token", { grant_type: DEVICE_GRANT, device_code: login.deviceCode }, signal);
  if (answer.error === "authorization_pending" || answer.error === "slow_down" || answer.error === "expired_token") return answer.error;
  if (answer.error === "access_denied") fail("AUTH_REQUIRED", "The sign-in was declined.", { upstream_status: answer.status });
  return accepted(tokenSchema, answer);
}

async function persist(dataDir: string, session: StoredSession): Promise<void> {
  const file = join(dataDir, SESSION_FILE), temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(session), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch (error) { await rm(temporary, { force: true }); throw error; }
}

/** The signed-in API session. The caller holds the data-directory lease, so this process owns the file. */
export class ApiSession {
  private refreshing?: Promise<string>;
  /** Why this session can never be refreshed again. */
  private ended?: string;
  private constructor(private readonly dataDir: string, private readonly transport: Transport, private stored: StoredSession) {}
  static async load(dataDir: string, transport: Transport): Promise<ApiSession | undefined> {
    let raw: string;
    try { raw = await readFile(join(dataDir, SESSION_FILE), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    let json: unknown;
    try { json = JSON.parse(raw); } catch { json = null; }
    const parsed = sessionSchema.safeParse(json);
    if (!parsed.success) fail("CONFIGURATION_ERROR", "The stored API session is invalid. Delete api-session.json from the data directory and sign in again.");
    return new ApiSession(dataDir, transport, parsed.data);
  }
  /** A new, unsaved session. Without an expected account, as on the first sign-in, it adopts the one that signed in. */
  static fromLogin(dataDir: string, transport: Transport, tokens: Tokens, expectedUserId?: string): ApiSession {
    if (!tokens.refresh_token) fail("SCHEMA_CHANGED", `Alza issued no refresh token. ${SWITCH_HINT}`);
    const userId = claims(tokens.access_token).sub;
    if (expectedUserId && userId !== expectedUserId) fail("AUTH_ACCOUNT_MISMATCH", "The sign-in was for a different Alza account than the configured one.");
    return new ApiSession(dataDir, transport, { version: 1, generation: randomUUID(), expectedUserId: userId, visitorId: randomUUID(), accessToken: tokens.access_token, refreshToken: tokens.refresh_token, signedInAt: new Date().toISOString() });
  }
  async save(): Promise<void> {
    await persist(this.dataDir, this.stored);
    log.info("api_session.login_completed");
  }
  /** Stops refreshes for good, so a late one cannot overwrite the session that replaces this one. */
  async retire(): Promise<void> { this.ended = "A newer Alza sign-in replaced this session."; await this.settled(); }
  get generation(): string { return this.stored.generation; }
  get expectedUserId(): string { return this.stored.expectedUserId; }
  get visitorId(): string { return this.stored.visitorId; }
  get expiresAt(): string { return new Date(claims(this.stored.accessToken).exp * 1000).toISOString(); }
  /**
   * A valid access token for the configured account, refreshed once for all concurrent callers when it nears expiry
   * or when Alza rejected the current token (`rejected`) before its expiry.
   */
  async accessToken(rejected?: string): Promise<string> {
    if (this.ended) fail("AUTH_REQUIRED", this.ended);
    const current = this.stored.accessToken;
    if (rejected !== current && claims(current).exp * 1000 - Date.now() > REFRESH_MARGIN_MS) return current;
    this.refreshing ??= this.refresh().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  /** Resolves when no refresh is writing the session file. */
  async settled(): Promise<void> { await this.refreshing?.catch(() => {}); }
  private async refresh(): Promise<string> {
    const started = performance.now();
    try {
      const tokens = await tokenRequest(this.transport, { grant_type: "refresh_token", refresh_token: this.stored.refreshToken });
      if (claims(tokens.access_token).sub !== this.stored.expectedUserId) fail("AUTH_ACCOUNT_MISMATCH", "Alza refreshed the API session for a different account.");
      // Persist before use: a rotated refresh token may already invalidate the old one.
      const next = { ...this.stored, accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? this.stored.refreshToken };
      await persist(this.dataDir, next);
      this.stored = next;
      log.info("api_session.refreshed", { duration_ms: performance.now() - started, rotated: !!tokens.refresh_token });
      return next.accessToken;
    } catch (error) {
      const failure = failureOf(error);
      if (failure.code === "AUTH_REQUIRED") this.ended = failure.message;
      log.warn("api_session.refresh_failed", { duration_ms: performance.now() - started, code: failure.code });
      throw error;
    }
  }
}
