import type { AuditEvent } from "./api-client.js";

export interface AuditItem {
  id: string;
  action: string;
  target: string;
  targetId?: string;
  /** Name of the review link, when a client made the decision on it. */
  via?: string;
  actorSub?: string;
  aiAppName?: string;
  outcome?: string;
  at: string;
}

export function activityItem(event: AuditEvent): AuditItem {
  const { actorSub, aiAppName, shareLabel } = event.metadata ?? {};
  return {
    id: event.id,
    action: event.action,
    target: event.targetType.replace(/_/g, " "),
    targetId: event.targetId,
    via: typeof shareLabel === "string" ? shareLabel : undefined,
    actorSub: typeof actorSub === "string" ? actorSub : undefined,
    aiAppName: typeof aiAppName === "string" ? aiAppName : undefined,
    outcome: event.outcome,
    at: new Date(event.createdAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }),
  };
}

export function activityActor(event: AuditItem, members: Array<{ userSub: string; email: string; isYou: boolean }>): string {
  if (!event.actorSub) return "";
  const member = members.find((m) => m.userSub === event.actorSub);
  const name = member?.isYou ? "You" : member?.email || `Member ${event.actorSub.slice(0, 8)}`;
  return event.aiAppName ? `${name} via ${event.aiAppName}` : name;
}
