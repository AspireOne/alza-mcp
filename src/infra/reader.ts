import type { AuthMode, Failure, Provider } from "../domain/contracts.js";
import type { Operation } from "./operation.js";

export interface Document {
  url: string;
  html: string;
  status: number | null;
  headers: Record<string, string>;
}
export type DetailSection = "description" | "specifications" | "variants" | "documents";
/** What shared research logic needs from any backend's per-operation data access. */
export interface Source {
  readonly provider: Provider;
  readonly context: string;
  json(url: string, body?: unknown): Promise<unknown>;
  // Lazy sources must freshly verify this operation before a cache-only result is used.
  verify?(): Promise<void>;
}
export interface Reader extends Source {
  readonly canPost: boolean;
  page(url: string, options?: { detail?: readonly DetailSection[]; stock?: boolean; category?: boolean }): Promise<Document>;
}
/** Status fields every backend reports; backends add their own details. */
export interface AccessStatus { account_configured: boolean; active_requests: number; last_failure: Failure | null; [detail: string]: unknown }
export interface Access<S extends Source = Reader> {
  run<T>(op: Operation, work: (source: S) => Promise<T>, expectedContext?: string): Promise<T>;
  status(): AccessStatus;
  close(): Promise<void>;
}
export interface BrowserOptions { auth: AuthMode; signal?: AbortSignal }
