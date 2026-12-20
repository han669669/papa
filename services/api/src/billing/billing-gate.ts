import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

/** Maximum age of the gate's last full sweep before hourly checks fail open to Aurora. */
export const BILLING_GATE_MAX_STALE_MS = 23 * 3_600_000;
/** Timeout bound for best-effort SSM dirty writes on API/webhook paths so SSM never stalls HTTP responses. */
export const BILLING_GATE_DIRTY_TIMEOUT_MS = 1_500;

/** Single-writer dirty signal written ONLY by ApiFunction (/papa/<stage>/billing-gate/{plan-dirty,mail-dirty}). */
export interface BillingDirtySignal {
  v: 1;
  dirtyAt: number;
}

/** Single-writer state written ONLY by PlanCheckFunction (/papa/<stage>/billing-gate/plan-state). */
export interface PlanCheckGateState {
  v: 1;
  ackDirtyAt: number;
  hasOpenDisputes: boolean;
  nextPlanDueAt: number | null;
  lastSweepAt: number;
}

/** Single-writer state written ONLY by ApiFunction PlanMail (/papa/<stage>/billing-gate/mail-state). */
export interface PlanMailGateState {
  v: 1;
  ackDirtyAt: number;
  planMailPending: boolean;
  nextMailDueAt: number | null;
  lastSweepAt: number;
}

export interface BillingGate {
  readPlanDirty(): Promise<BillingDirtySignal | null>;
  readMailDirty(): Promise<BillingDirtySignal | null>;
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

/** Parse and validate a dirty signal JSON. Any invalid shape returns null so callers fail open. */
export function parseBillingDirtySignal(raw: string | undefined | null): BillingDirtySignal | null {
  const obj = parseObject(raw);
  if (!obj || obj.v !== 1 || !isNonNegFinite(obj.dirtyAt)) return null;
  return { v: 1, dirtyAt: obj.dirtyAt };
}

/** Parse and validate PlanCheck gate state JSON. Any invalid field returns null so callers fail open. */
export function parsePlanCheckGateState(raw: string | undefined | null): PlanCheckGateState | null {
  const obj = parseObject(raw);
  if (!obj || obj.v !== 1) return null;
  if (!isNonNegFinite(obj.ackDirtyAt)) return null;
  if (typeof obj.hasOpenDisputes !== "boolean") return null;
  if (obj.nextPlanDueAt !== null && (typeof obj.nextPlanDueAt !== "number" || !Number.isFinite(obj.nextPlanDueAt))) return null;
  if (!isNonNegFinite(obj.lastSweepAt)) return null;
  return {
    v: 1,
    ackDirtyAt: obj.ackDirtyAt,
    hasOpenDisputes: obj.hasOpenDisputes,
    nextPlanDueAt: obj.nextPlanDueAt,
    lastSweepAt: obj.lastSweepAt,
  };
}

/** Parse and validate PlanMail gate state JSON. Any invalid field returns null so callers fail open. */
export function parsePlanMailGateState(raw: string | undefined | null): PlanMailGateState | null {
  const obj = parseObject(raw);
  if (!obj || obj.v !== 1) return null;
  if (!isNonNegFinite(obj.ackDirtyAt)) return null;
  if (typeof obj.planMailPending !== "boolean") return null;
  if (obj.nextMailDueAt !== null && (typeof obj.nextMailDueAt !== "number" || !Number.isFinite(obj.nextMailDueAt))) return null;
  if (!isNonNegFinite(obj.lastSweepAt)) return null;
  return {
    v: 1,
    ackDirtyAt: obj.ackDirtyAt,
    planMailPending: obj.planMailPending,
    nextMailDueAt: obj.nextMailDueAt,
    lastSweepAt: obj.lastSweepAt,
  };
}

/** Fail-open check for hourly PlanCheck: returns true whenever Aurora must be woken. */
export function isPlanCheckGateOpen(
  state: PlanCheckGateState | null,
  dirty: BillingDirtySignal | null,
  now: number,
): boolean {
  if (!state || !dirty) return true;
  if (state.lastSweepAt > now || now - state.lastSweepAt >= BILLING_GATE_MAX_STALE_MS) return true;
  if (dirty.dirtyAt > state.ackDirtyAt) return true;
  if (state.hasOpenDisputes) return true;
  if (state.nextPlanDueAt !== null && now >= state.nextPlanDueAt) return true;
  return false;
}

/** Fail-open check for hourly PlanMail: returns true whenever Aurora must be woken. */
export function isPlanMailGateOpen(
  state: PlanMailGateState | null,
  dirty: BillingDirtySignal | null,
  now: number,
): boolean {
  if (!state || !dirty) return true;
  if (state.lastSweepAt > now || now - state.lastSweepAt >= BILLING_GATE_MAX_STALE_MS) return true;
  if (dirty.dirtyAt > state.ackDirtyAt) return true;
  if (state.planMailPending) return true;
  if (state.nextMailDueAt !== null && now >= state.nextMailDueAt) return true;
  return false;
}

/** Best-effort helper to signal dirty flags without ever throwing into an HTTP response. */
export async function markBillingGateDirty(
  gate: Pick<BillingGate, "markPlanDirty" | "markMailDirty"> | undefined,
  opts: { plan?: boolean; mail?: boolean } = { plan: true, mail: true },
): Promise<void> {
  if (!gate) return;
  const tasks: Array<Promise<void>> = [];
  if (opts.plan) {
    tasks.push(
      gate.markPlanDirty().catch((error: unknown) => {
        console.warn(`billing_gate_mark_dirty_failed plan ${error instanceof Error ? error.name : "unknown"}`);
      }),
    );
  }
  if (opts.mail) {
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
  ): Promise<{ Parameter?: { Value?: string } }>;
}

/** Standard SSM Parameter Store implementation using 4 single-writer parameters ($0.00/mo). */
export function createSsmBillingGate(options: {
  region: string;
  prefix: string;
  client?: SsmBillingGateClient;
  now?: () => number;
  dirtyTimeoutMs?: number;
}): BillingGate {
  const ssm = options.client ?? (new SSMClient({ region: options.region }) as unknown as SsmBillingGateClient);
  const prefix = options.prefix.replace(/\/+$/, "");
  const now = options.now ?? Date.now;
  const dirtyTimeoutMs = options.dirtyTimeoutMs ?? BILLING_GATE_DIRTY_TIMEOUT_MS;
  const planDirtyParam = `${prefix}/plan-dirty`;
  const mailDirtyParam = `${prefix}/mail-dirty`;
  const planStateParam = `${prefix}/plan-state`;
  const mailStateParam = `${prefix}/mail-state`;

  const readDirty = async (parameterName: string): Promise<BillingDirtySignal | null> => {
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: parameterName }));
      return parseBillingDirtySignal(res.Parameter?.Value);
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      if (name === "ParameterNotFound") return { v: 1, dirtyAt: 0 };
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

  const writeJson = async (parameterName: string, value: unknown, timeoutMs?: number): Promise<void> => {
    const command = new PutParameterCommand({
      Name: parameterName,
      Value: JSON.stringify(value),
      Type: "String",
      Overwrite: true,
    });
    await ssm.send(command, timeoutMs ? { abortSignal: AbortSignal.timeout(timeoutMs) } : undefined);
  };

  return {
    readPlanDirty: () => readDirty(planDirtyParam),
    readMailDirty: () => readDirty(mailDirtyParam),
    readPlanState: () => readState(planStateParam, parsePlanCheckGateState),
    writePlanState: async (state) => {
      try {
        await writeJson(planStateParam, state);
      } catch (error) {
        console.error(`billing_gate_write_failed plan_state ${error instanceof Error ? error.name : "unknown"}`);
      }
    },
    readMailState: () => readState(mailStateParam, parsePlanMailGateState),
    writeMailState: async (state) => {
      try {
        await writeJson(mailStateParam, state);
      } catch (error) {
        console.error(`billing_gate_write_failed mail_state ${error instanceof Error ? error.name : "unknown"}`);
      }
    },
    markPlanDirty: async () => {
      try {
        await writeJson(planDirtyParam, { v: 1, dirtyAt: now() } satisfies BillingDirtySignal, dirtyTimeoutMs);
      } catch (error) {
        console.warn(`billing_gate_mark_dirty_failed plan ${error instanceof Error ? error.name : "unknown"}`);
      }
    },
    markMailDirty: async () => {
      try {
        await writeJson(mailDirtyParam, { v: 1, dirtyAt: now() } satisfies BillingDirtySignal, dirtyTimeoutMs);
      } catch (error) {
        console.warn(`billing_gate_mark_dirty_failed mail ${error instanceof Error ? error.name : "unknown"}`);
      }
    },
  };
}
