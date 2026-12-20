import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

/** Maximum age of the gate's last full sweep before hourly checks fail open to Aurora. */
export const BILLING_GATE_MAX_STALE_MS = 23 * 3_600_000;
/** Total time budget for best-effort SSM dirty writes (including 1 throttling retry) so SSM never stalls HTTP responses. */
export const BILLING_GATE_DIRTY_TIMEOUT_MS = 1_500;

/** Server-assigned strictly monotonic SSM Parameter.Version for plan-dirty / mail-dirty. */
export interface BillingDirtyVersion {
  version: number;
}

/** Single-writer state written ONLY by PlanCheckFunction (/papa/<stage>/billing-gate/plan-state). */
export interface PlanCheckGateState {
  v: 1;
  ackVersion: number;
  hasOpenDisputes: boolean;
  nextPlanDueAt: number | null;
  lastSweepAt: number;
  retrySince: number | null;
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
  writePlanState(state: PlanCheckGateState): Promise<void>;
  readMailState(): Promise<PlanMailGateState | null>;
  writeMailState(state: PlanMailGateState): Promise<void>;
  markPlanDirty(): Promise<void>;
  markMailDirty(): Promise<void>;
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
  const hasIncomplete = obj.hasIncomplete === undefined ? false : obj.hasIncomplete;
  if (typeof hasIncomplete !== "boolean") return null;
  return {
    v: 1,
    ackVersion: obj.ackVersion,
    hasOpenDisputes: obj.hasOpenDisputes,
    nextPlanDueAt: obj.nextPlanDueAt,
    lastSweepAt: obj.lastSweepAt,
    retrySince,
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
  if (state.hasIncomplete || state.retrySince !== null) return true;
  if (state.lastSweepAt > now || now - state.lastSweepAt >= BILLING_GATE_MAX_STALE_MS) return true;
  if (dirty.version > state.ackVersion) return true;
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
  if (dirty.version > state.ackVersion) return true;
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
        console.warn(`billing_gate_mark_dirty_failed plan ${error instanceof Error ? error.name : "unknown"}`);
      }),
    );
  }
  if (opts.mail && gate.markMailDirty) {
    tasks.push(
      gate.markMailDirty().catch((error: unknown) => {
        console.warn(`billing_gate_mark_dirty_failed mail ${error instanceof Error ? error.name : "unknown"}`);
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

const THROTTLE_ERRORS = new Set(["ThrottlingException", "TooManyUpdates", "RequestLimitExceeded"]);

/** Standard SSM Parameter Store implementation using atomic server-assigned Parameter.Version ($0.00/mo). */
export function createSsmBillingGate(options: {
  region: string;
  prefix: string;
  client?: SsmBillingGateClient;
  dirtyTimeoutMs?: number;
}): BillingGate {
  const ssm = options.client ?? (new SSMClient({ region: options.region }) as unknown as SsmBillingGateClient);
  const prefix = options.prefix.replace(/\/+$/, "");
  const dirtyTimeoutMs = options.dirtyTimeoutMs ?? BILLING_GATE_DIRTY_TIMEOUT_MS;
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

  const readState = async <T>(
    parameterName: string,
    parse: (raw: string | undefined | null) => T | null,
  ): Promise<T | null> => {
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: parameterName }));
      return parse(res.Parameter?.Value);
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      if (name !== "ParameterNotFound") {
        console.error(`billing_gate_read_failed ${name}`);
      }
      return null;
    }
  };

  const bumpDirtyVersion = async (parameterName: string, label: string): Promise<void> => {
    const deadline = Date.now() + dirtyTimeoutMs;
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        console.warn(`billing_gate_mark_dirty_failed ${label} TimeoutError`);
        return;
      }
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
        const name = error instanceof Error ? error.name : "unknown";
        if (attempt === 0 && THROTTLE_ERRORS.has(name) && deadline - Date.now() > 100) {
          await new Promise((r) => setTimeout(r, 75));
          continue;
        }
        console.warn(`billing_gate_mark_dirty_failed ${label} ${name}`);
        return;
      }
    }
  };

  const writeState = async (parameterName: string, label: string, state: unknown): Promise<void> => {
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
    }
  };

  return {
    readPlanDirty: () => readDirtyVersion(planDirtyParam),
    readMailDirty: () => readDirtyVersion(mailDirtyParam),
    readPlanState: () => readState(planStateParam, parsePlanCheckGateState),
    writePlanState: (state) => writeState(planStateParam, "plan_state", state),
    readMailState: () => readState(mailStateParam, parsePlanMailGateState),
    writeMailState: (state) => writeState(mailStateParam, "mail_state", state),
    markPlanDirty: () => bumpDirtyVersion(planDirtyParam, "plan"),
    markMailDirty: () => bumpDirtyVersion(mailDirtyParam, "mail"),
  };
}
