import { setTimeout as sleep } from "node:timers/promises";
import { pollDeviceLogin, startDeviceLogin, type DeviceLogin } from "./api-session.js";
import type { Transport } from "./api-transport.js";
import { failureOf, FailureError } from "./failure.js";
import { log } from "./logger.js";

type Tokens = Exclude<Awaited<ReturnType<typeof pollDeviceLogin>>, string>;

/** Signs the running server in: the user approves a link on any device while this polls Alza for the tokens. */
export class ApiSignIn {
  private readonly controller = new AbortController();
  private live?: Promise<DeviceLogin>;
  private round?: Promise<number | undefined>;
  private nextPollAt = 0;
  private polling?: Promise<void>;
  private problem?: string;
  constructor(private readonly transport: Transport, private readonly pollMs: number, private readonly complete: (tokens: Tokens) => Promise<void>) {}

  /** Tells the agent how to get the user signed in. Every caller gets the same link until it is used or expires. */
  async prompt(): Promise<string> {
    this.live ??= this.start();
    const { url, userCode, expiresAt } = await this.live;
    return `${this.problem ? `The last sign-in attempt failed: ${this.problem} ` : ""}Show the user this link and ask them to sign in to Alza and approve it, on any device: ${url} Alza shows the code ${userCode} for them to compare. The link works until ${new Date(expiresAt).toISOString()}. Once they confirm, repeat the call; the server picks up the sign-in by itself. After the link expires, repeating the call returns a new one.`;
  }
  /**
   * Waits for the next poll of a live link, so a call made right after the user's approval sees the new session.
   * Returns at once while a rate limit delays that poll beyond the usual interval.
   */
  async polled(): Promise<void> { if (this.nextPollAt - Date.now() <= this.pollMs) await this.round; }
  async close(): Promise<void> {
    this.controller.abort();
    await this.live?.catch(() => {});
    await this.polling;
  }

  private async start(): Promise<DeviceLogin> {
    try {
      const login = await startDeviceLogin(this.transport, this.controller.signal);
      log.info("api_sign_in.started", { expires_at: new Date(login.expiresAt).toISOString() });
      this.polling = this.run(login);
      return login;
    } catch (error) {
      this.live = undefined;
      log.warn("api_sign_in.start_failed", { code: failureOf(error).code });
      throw error;
    }
  }
  private async run(login: DeviceLogin): Promise<void> {
    let delayMs: number | undefined = Math.max(login.intervalMs, this.pollMs);
    while (delayMs !== undefined) {
      this.nextPollAt = Date.now() + delayMs;
      this.round = this.poll(login, delayMs);
      delayMs = await this.round;
    }
  }
  /** Returns the delay before the next poll, or undefined once the link is finished. Never rejects. */
  private async poll(login: DeviceLogin, delayMs: number): Promise<number | undefined> {
    const { signal } = this.controller;
    try {
      await sleep(Math.min(delayMs, login.expiresAt - Date.now()), undefined, { signal });
      let nextMs = Math.max(login.intervalMs, this.pollMs);
      const answer = await pollDeviceLogin(this.transport, login, signal).catch(error => {
        if (signal.aborted || (error instanceof FailureError && !error.failure.retryable)) throw error;
        const failure = failureOf(error);
        nextMs = Math.max(nextMs, failure.retry_after_ms ?? 0);
        log.warn("api_sign_in.poll_failed", { code: failure.code, next_poll_ms: nextMs });
        return "authorization_pending" as const;
      });
      if (typeof answer === "object") {
        await this.complete(answer);
        this.problem = undefined;
      } else {
        if (answer === "slow_down") nextMs = login.intervalMs = nextMs + this.pollMs;
        if (answer !== "expired_token" && Date.now() < login.expiresAt) return nextMs;
        log.info("api_sign_in.expired");
      }
    } catch (error) {
      if (!signal.aborted) {
        const failure = failureOf(error);
        this.problem = failure.message;
        log.warn("api_sign_in.failed", { code: failure.code });
      }
    }
    this.live = undefined;
    return undefined;
  }
}
