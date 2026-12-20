import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

/** Maximum age of the gate's last full sweep before hourly checks fail open to Aurora. */
export const BILLING_GATE_MAX_STALE_MS = 23 * 3_600_000;
/** Total time budget for best-effort SSM dirty writes (3 attempts with 50/150/350ms backoff) so SSM never stalls HTTP responses. */
export const BILLING_GATE_DIRTY_TIMEOUT_MS = 2_000;
const DIRTY_RETRY_BACKOFF_MS = [50, 150, 350] as const;
const DIRTY_MAX_ATTEMPTS = 3;

/** Server-assigned strictly monotonic SSM Parameter.Version for plan-dirty / mail-dirty. */
export interface BillingDirtyVersion {
  version: number;
}

/** Unfinished 180-day dispute slice persisted across hourly runs so crossing midnight never drops it. */
export interface RetryDisputeWindow {
  since: number;
  before: number;
}

/** Single-writer state written ONLY by PlanCheckFunction (/papa/<stage>/billing-gate/plan-state). */
export interface PlanCheckGateState {
  v: 1;
  ackVersion: number;
  hasOpenDisputes: boolean;
  nextPlanDueAt: number | null;
  lastSweepAt: number;
  retrySince: number | null;
  retryDisputeWindows: RetryDisputeWindow[];
  mailSignalPending?: boolean;
  hasIncomplete: boolean;
}

/** Single-writer state written ONLY by ApiFunction PlanMail (/papa/<stage>/billing-gate/mail-state). */
export interface PlanMailGateState {
  v: 1;
  ackVersion: number;
  planMailPending: boolean;
  nextMailDueAt: number | null;
  lastSweepAt: number;
}

export interface BillingGate {
  readPlanDirty(): Promise<BillingDirtyVersion | null>;
  readMailDirty(): Promise<BillingDirtyVersion | null>;
  readPlanState(): Promise<PlanCheckGateState | null>;
  /** Optional extended read distinguishing SSM errors (ok: false) from ParameterNotFound (ok: true, state: null). */
  readPlanStateStatus?(): Promise<{ ok: true; state: PlanCheckGateState | null } | { ok: false }>;
  writePlanState(state: PlanCheckGateState, opts?: { throwOnError?: boolean }): Promise<void>;
  readMailState(): Promise<PlanMailGateState | null>;
  writeMailState(state: PlanMailGateState, opts?: { throwOnError?: boolean }): Promise<void>;
  markPlanDirty(opts?: { throwOnError?: boolean }): Promise<void>;
  markMailDirty(opts?: { throwOnError?: boolean }): Promise<void>;
  enqueueDirtyFallback?(opts: { plan: boolean; mail: boolean }): Promise<void>;
}

function parseObject(raw: string | undefined | null): Record<string, unknown> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function isNonNegFinite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isNullableFinite(v: unknown): v is number | null {
  return v === null || (typeof v === "number" && Number.isFinite(v));
}

function parseRetryDisputeWindow(v: unknown): RetryDisputeWindow | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) return undefined;
  const obj = v as Record<string, unknown>;
  if (typeof obj.since !== "number" || !Number.isFinite(obj.since)) return undefined;
  if (typeof obj.before !== "number" || !Number.isFinite(obj.before)) return undefined;
  if (obj.since >= obj.before) return undefined;
  return { since: obj.since, before: obj.before };
}

function parseRetryDisputeWindows(v: unknown, legacySingle: unknown): RetryDisputeWindow[] | undefined {
  if (v === undefined) {
    const single = parseRetryDisputeWindow(legacySingle);
    if (single === undefined) return undefined;
    return single ? [single] : [];
  }
  if (!Array.isArray(v)) return undefined;
  const out: RetryDisputeWindow[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    const parsed = parseRetryDisputeWindow(item);
    if (!parsed) return undefined;
    const key = `${parsed.since}:${parsed.before}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(parsed);
    }
  }
  return out.slice(0, 24);
}

/** Parse and validate PlanCheck gate state JSON. Any invalid field returns null so callers fail open. */
export function parsePlanCheckGateState(raw: string | undefined | null): PlanCheckGateState | null {
  const obj = parseObject(raw);
  if (!obj || obj.v !== 1) return null;
  if (!isNonNegFinite(obj.ackVersion) || !Number.isInteger(obj.ackVersion)) return null;
  if (typeof obj.hasOpenDisputes !== "boolean") return null;
  if (!isNullableFinite(obj.nextPlanDueAt)) return null;
  if (!isNonNegFinite(obj.lastSweepAt)) return null;
  const retrySince = obj.retrySince === undefined ? null : obj.retrySince;
  if (!isNullableFinite(retrySince)) return null;
  const retryDisputeWindows = parseRetryDisputeWindows(obj.retryDisputeWindows, obj.retryDisputeWindow);
  if (retryDisputeWindows === undefined) return null;
  const mailSignalPending = obj.mailSignalPending === undefined ? false : obj.mailSignalPending;
  if (typeof mailSignalPending !== "boolean") return null;
  const hasIncomplete = obj.hasIncomplete === undefined ? false : obj.hasIncomplete;
  if (typeof hasIncomplete !== "boolean") return null;
  return {
    v: 1,
    ackVersion: obj.ackVersion,
    hasOpenDisputes: obj.hasOpenDisputes,
    nextPlanDueAt: obj.nextPlanDueAt,
    lastSweepAt: obj.lastSweepAt,
    retrySince,
    retryDisputeWindows,
    mailSignalPending,
    hasIncomplete,
  };
}

/** Parse and validate PlanMail gate state JSON. Any invalid field returns null so callers fail open. */
export function parsePlanMailGateState(raw: string | undefined | null): PlanMailGateState | null {
  const obj = parseObject(raw);
  if (!obj || obj.v !== 1) return null;
  if (!isNonNegFinite(obj.ackVersion) || !Number.isInteger(obj.ackVersion)) return null;
  if (typeof obj.planMailPending !== "boolean") return null;
  if (!isNullableFinite(obj.nextMailDueAt)) return null;
  if (!isNonNegFinite(obj.lastSweepAt)) return null;
  return {
    v: 1,
    ackVersion: obj.ackVersion,
    planMailPending: obj.planMailPending,
    nextMailDueAt: obj.nextMailDueAt,
    lastSweepAt: obj.lastSweepAt,
  };
}

/** Fail-open check for hourly PlanCheck: returns true whenever Aurora must be woken. */
export function isPlanCheckGateOpen(
  state: PlanCheckGateState | null,
  dirty: BillingDirtyVersion | null,
  now: number,
): boolean {
  if (!state || !dirty) return true;
  if (state.hasIncomplete || state.retrySince !== null || state.retryDisputeWindows.length > 0 || state.mailSignalPending) return true;
  if (state.lastSweepAt > now || now - state.lastSweepAt >= BILLING_GATE_MAX_STALE_MS) return true;
  if (dirty.version !== state.ackVersion) return true;
  if (state.hasOpenDisputes) return true;
  if (state.nextPlanDueAt !== null && now >= state.nextPlanDueAt) return true;
  return false;
}

/** Fail-open check for hourly PlanMail: returns true whenever Aurora must be woken. */
export function isPlanMailGateOpen(
  state: PlanMailGateState | null,
  dirty: BillingDirtyVersion | null,
  now: number,
): boolean {
  if (!state || !dirty) return true;
  if (state.lastSweepAt > now || now - state.lastSweepAt >= BILLING_GATE_MAX_STALE_MS) return true;
  if (dirty.version !== state.ackVersion) return true;
  if (state.planMailPending) return true;
  if (state.nextMailDueAt !== null && now >= state.nextMailDueAt) return true;
  return false;
}

/** Best-effort helper to signal dirty flags without ever throwing into an HTTP response. */
export async function markBillingGateDirty(
  gate: Partial<Pick<BillingGate, "markPlanDirty" | "markMailDirty">> | undefined,
  opts: { plan?: boolean; mail?: boolean } = { plan: true, mail: true },
): Promise<void> {
  if (!gate) return;
  const tasks: Array<Promise<void>> = [];
  if (opts.plan && gate.markPlanDirty) {
    tasks.push(
      gate.markPlanDirty().catch((error: unknown) => {
        console.error(JSON.stringify({ event: "billing_gate_mark_dirty_failed", label: "plan", error: error instanceof Error ? error.name : "unknown" }));
      }),
    );
  }
  if (opts.mail && gate.markMailDirty) {
    tasks.push(
      gate.markMailDirty().catch((error: unknown) => {
        console.error(JSON.stringify({ event: "billing_gate_mark_dirty_failed", label: "mail", error: error instanceof Error ? error.name : "unknown" }));
      }),
    );
  }
  await Promise.all(tasks);
}

export interface SsmBillingGateClient {
  send(
    command: GetParameterCommand | PutParameterCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{ Parameter?: { Value?: string; Version?: number } }>;
}

const RETRYABLE_SSM_ERRORS = new Set([
  "ThrottlingException",
  "TooManyUpdates",
  "RequestLimitExceeded",
  "InternalServerError",
  "ServiceUnavailable",
  "TimeoutError",
  "AbortError",
  "NetworkingError",
]);

/** Standard SSM Parameter Store implementation using atomic server-assigned Parameter.Version ($0.00/mo). */
export function createSsmBillingGate(options: {
  region: string;
  prefix: string;
  client?: SsmBillingGateClient;
  dirtyTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Durable fallback invoked when all 3 dirty-write attempts fail (e.g. async Lambda self-invoke). */
  onDirtyExhausted?: (opts: { plan: boolean; mail: boolean }) => Promise<void>;
}): BillingGate {
  const ssm = options.client ?? (new SSMClient({ region: options.region }) as unknown as SsmBillingGateClient);
  const prefix = options.prefix.replace(/\/+$/, "");
  const dirtyTimeoutMs = options.dirtyTimeoutMs ?? BILLING_GATE_DIRTY_TIMEOUT_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const planDirtyParam = `${prefix}/plan-dirty`;
  const mailDirtyParam = `${prefix}/mail-dirty`;
  const planStateParam = `${prefix}/plan-state`;
  const mailStateParam = `${prefix}/mail-state`;

  const readDirtyVersion = async (parameterName: string): Promise<BillingDirtyVersion | null> => {
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: parameterName }));
      const version = Number(res.Parameter?.Version);
      if (!Number.isInteger(version) || version < 1) return null;
      return { version };
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      console.error(`billing_gate_read_failed ${name}`);
      return null;
    }
  };

  const readStateStatus = async <T>(
    parameterName: string,
    parse: (raw: string | undefined | null) => T | null,
  ): Promise<{ ok: true; state: T | null } | { ok: false }> => {
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: parameterName }));
      return { ok: true, state: parse(res.Parameter?.Value) };
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      if (name === "ParameterNotFound") {
        return { ok: true, state: null };
      }
      console.error(`billing_gate_read_failed ${name}`);
      return { ok: false };
    }
  };

  const bumpDirtyVersion = async (
    parameterName: string,
    label: "plan" | "mail",
    opts?: { throwOnError?: boolean },
  ): Promise<void> => {
    const deadline = Date.now() + dirtyTimeoutMs;
    let lastErrorName = "unknown";
    let lastThrown: unknown = new Error("billing_gate_mark_dirty_timeout");
    let attempts = 0;
    for (let attempt = 0; attempt < DIRTY_MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastErrorName = "TimeoutError";
        lastThrown = new Error("billing_gate_mark_dirty_timeout");
        break;
      }
      attempts += 1;
      try {
        await ssm.send(
          new PutParameterCommand({
            Name: parameterName,
            Value: "1",
            Type: "String",
            Overwrite: true,
          }),
          { abortSignal: AbortSignal.timeout(remaining) },
        );
        return;
      } catch (error) {
        lastThrown = error;
        lastErrorName = error instanceof Error ? error.name : "unknown";
        const backoff = DIRTY_RETRY_BACKOFF_MS[attempt] ?? 350;
        if (attempt + 1 < DIRTY_MAX_ATTEMPTS && RETRYABLE_SSM_ERRORS.has(lastErrorName) && deadline - Date.now() > backoff) {
          await sleep(backoff);
          continue;
        }
        break;
      }
    }
    console.error(JSON.stringify({ event: "billing_gate_mark_dirty_failed", label, attempts, error: lastErrorName }));
    if (opts?.throwOnError) {
      throw lastThrown instanceof Error ? lastThrown : new Error(`billing_gate_mark_dirty_failed:${label}`);
    }
    if (options.onDirtyExhausted) {
      await options.onDirtyExhausted({ plan: label === "plan", mail: label === "mail" }).catch((err: unknown) => {
        console.error(JSON.stringify({ event: "billing_gate_dirty_fallback_failed", label, error: err instanceof Error ? err.name : "unknown" }));
      });
    }
  };

  const writeState = async (
    parameterName: string,
    label: string,
    state: unknown,
    opts?: { throwOnError?: boolean },
  ): Promise<void> => {
    try {
      await ssm.send(
        new PutParameterCommand({
          Name: parameterName,
          Value: JSON.stringify(state),
          Type: "String",
          Overwrite: true,
        }),
      );
    } catch (error) {
      console.error(`billing_gate_write_failed ${label} ${error instanceof Error ? error.name : "unknown"}`);
      if (opts?.throwOnError) throw error;
    }
  };

  return {
    readPlanDirty: () => readDirtyVersion(planDirtyParam),
    readMailDirty: () => readDirtyVersion(mailDirtyParam),
    readPlanState: async () => {
      const res = await readStateStatus(planStateParam, parsePlanCheckGateState);
      return res.ok ? res.state : null;
    },
    readPlanStateStatus: () => readStateStatus(planStateParam, parsePlanCheckGateState),
    writePlanState: (state, opts) => writeState(planStateParam, "plan_state", state, opts),
    readMailState: async () => {
      const res = await readStateStatus(mailStateParam, parsePlanMailGateState);
      return res.ok ? res.state : null;
    },
    writeMailState: (state, opts) => writeState(mailStateParam, "mail_state", state, opts),
    markPlanDirty: (opts) => bumpDirtyVersion(planDirtyParam, "plan", opts),
    markMailDirty: (opts) => bumpDirtyVersion(mailDirtyParam, "mail", opts),
    enqueueDirtyFallback: options.onDirtyExhausted
      ? async (opts) => {
          try {
            await options.onDirtyExhausted!(opts);
          } catch (fallbackError) {
            console.error(JSON.stringify({ event: "billing_gate_fallback_failed", ...opts, error: fallbackError instanceof Error ? fallbackError.name : "unknown" }));
          }
        }
      : undefined,
  };
}
