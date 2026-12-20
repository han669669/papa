import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

/** Maximum age of the gate's last full sweep before hourly checks fail open to Aurora. */
export const BILLING_GATE_MAX_STALE_MS = 23 * 3_600_000;

/**
 * Zero-PII gate state stored in a single Standard SSM Parameter (/papa/<stage>/billing-gate).
 * Contains only booleans and epoch-millisecond timestamps — never workspace IDs, emails, or Stripe IDs.
 */
export interface BillingGateState {
  v: 1;
  dirty: boolean;
  hasOpenDisputes: boolean;
  planMailPending: boolean;
  nextPlanDueAt: number | null;
  nextMailDueAt: number | null;
  lastSweepAt: number;
}

export interface BillingGate {
  read(): Promise<BillingGateState | null>;
  write(state: BillingGateState): Promise<void>;
  markDirty(opts?: { planMailPending?: boolean }): Promise<void>;
}

/** Parse and validate gate JSON. Any missing or invalid field returns null so callers fail open. */
export function parseBillingGateState(raw: string | undefined | null): BillingGateState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (typeof obj.dirty !== "boolean") return null;
  if (typeof obj.hasOpenDisputes !== "boolean") return null;
  if (typeof obj.planMailPending !== "boolean") return null;
  if (obj.nextPlanDueAt !== null && (typeof obj.nextPlanDueAt !== "number" || !Number.isFinite(obj.nextPlanDueAt))) return null;
  if (obj.nextMailDueAt !== null && (typeof obj.nextMailDueAt !== "number" || !Number.isFinite(obj.nextMailDueAt))) return null;
  if (typeof obj.lastSweepAt !== "number" || !Number.isFinite(obj.lastSweepAt)) return null;
  return {
    v: 1,
    dirty: obj.dirty,
    hasOpenDisputes: obj.hasOpenDisputes,
    planMailPending: obj.planMailPending,
    nextPlanDueAt: obj.nextPlanDueAt,
    nextMailDueAt: obj.nextMailDueAt,
    lastSweepAt: obj.lastSweepAt,
  };
}

/** Fail-open check for hourly PlanCheck: returns true whenever Aurora must be woken. */
export function isPlanCheckGateOpen(gate: BillingGateState | null, now: number): boolean {
  if (!gate) return true;
  if (now - gate.lastSweepAt >= BILLING_GATE_MAX_STALE_MS) return true;
  if (gate.dirty || gate.hasOpenDisputes) return true;
  if (gate.nextPlanDueAt !== null && now >= gate.nextPlanDueAt) return true;
  return false;
}

/** Fail-open check for hourly PlanMail: returns true whenever Aurora must be woken. */
export function isPlanMailGateOpen(gate: BillingGateState | null, now: number): boolean {
  if (!gate) return true;
  if (now - gate.lastSweepAt >= BILLING_GATE_MAX_STALE_MS) return true;
  if (gate.dirty || gate.planMailPending) return true;
  if (gate.nextMailDueAt !== null && now >= gate.nextMailDueAt) return true;
  return false;
}

/** Best-effort helper to mark the gate dirty without ever throwing into an HTTP response. */
export async function markBillingGateDirty(
  gate: BillingGate | undefined,
  opts?: { planMailPending?: boolean },
): Promise<void> {
  if (!gate) return;
  try {
    await gate.markDirty(opts);
  } catch (error) {
    console.error(`billing_gate_mark_dirty_failed ${error instanceof Error ? error.name : "unknown"}`);
  }
}

export interface SsmBillingGateClient {
  send(command: GetParameterCommand | PutParameterCommand): Promise<{ Parameter?: { Value?: string } }>;
}

/** Standard SSM Parameter Store implementation of BillingGate ($0.00/mo). */
export function createSsmBillingGate(options: {
  region: string;
  parameterName: string;
  client?: SsmBillingGateClient;
}): BillingGate {
  const ssm = options.client ?? (new SSMClient({ region: options.region }) as unknown as SsmBillingGateClient);
  const { parameterName } = options;

  const read = async (): Promise<BillingGateState | null> => {
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: parameterName }));
      return parseBillingGateState(res.Parameter?.Value);
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      if (name !== "ParameterNotFound") {
        console.error(`billing_gate_read_failed ${name}`);
      }
      return null;
    }
  };

  const write = async (state: BillingGateState): Promise<void> => {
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
      console.error(`billing_gate_write_failed ${error instanceof Error ? error.name : "unknown"}`);
    }
  };

  const markDirty = async (opts?: { planMailPending?: boolean }): Promise<void> => {
    const current = await read();
    const next: BillingGateState = current
      ? {
          ...current,
          dirty: true,
          planMailPending: current.planMailPending || Boolean(opts?.planMailPending),
        }
      : {
          v: 1,
          dirty: true,
          hasOpenDisputes: false,
          planMailPending: Boolean(opts?.planMailPending),
          nextPlanDueAt: null,
          nextMailDueAt: null,
          lastSweepAt: 0,
        };
    await write(next);
  };

  return { read, write, markDirty };
}
