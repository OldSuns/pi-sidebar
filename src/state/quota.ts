/** Public quota data only; credentials and raw errors never enter the snapshot (SEC-3a). */
export type QuotaProviderId = "claude" | "codex" | "gemini" | "copilot" | "opencode";
export const QUOTA_PROVIDERS: readonly QuotaProviderId[] = ["claude", "codex", "gemini", "copilot", "opencode"];
export const QUOTA_PROVIDER_LABELS: Readonly<Record<QuotaProviderId, string>> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  copilot: "Copilot",
  opencode: "OpenCode Go",
};

export type QuotaPercentMode = "used" | "left";
export const QUOTA_INTERVAL_STEPS = [60, 180, 300, 600, 1800] as const;

/** Command presets are stricter than the numeric configuration range (CFG-2). */
export function parseQuotaInterval(value: string | undefined): number | undefined {
  return QUOTA_INTERVAL_STEPS.find((seconds) => formatQuotaInterval(seconds) === value);
}

export function formatQuotaInterval(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
}

export interface QuotaWindow {
  readonly id: string;
  readonly label: string;
  readonly usedPercent?: number;
  readonly unlimited?: boolean;
  /** Epoch milliseconds; countdowns use snapshot.clock (R-2). */
  readonly resetsAt?: number;
}

export type QuotaErrorCode = "timeout" | "network" | "http" | "rate-limited" | "invalid-response" | "source-read" | "unsupported-source";

export interface QuotaProviderSuccess {
  readonly plan?: string;
  readonly windows: readonly QuotaWindow[];
  readonly fetchedAt: number;
}

export type QuotaProviderState = { readonly id: QuotaProviderId; readonly label: string } & (
  | { readonly kind: "missing" | "expired" | "no-plan" | "loading" }
  | ({ readonly kind: "ok" } & QuotaProviderSuccess)
  | {
      readonly kind: "error";
      readonly code: QuotaErrorCode;
      readonly status?: number;
      readonly retryAt?: number;
      readonly lastSuccess?: QuotaProviderSuccess;
    }
);

export type QuotaMode = "off" | "paused" | "active";

export interface QuotaState {
  readonly mode: QuotaMode;
  readonly providers: readonly QuotaProviderState[];
}

export function emptyQuotaState(mode: QuotaMode = "off"): QuotaState {
  return { mode, providers: [] };
}
