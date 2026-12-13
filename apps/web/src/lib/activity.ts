import type { AuditEvent } from "./api-client.js";

export interface AuditItem {
  id: string;
  action: string;
  target: string;
  targetId?: string;
  /** Name of the review link, when a client made the decision on it. */
  via?: string;
  byYou?: boolean;
  actorSub?: string;
  aiAppName?: string;
  outcome?: string;
  at: string;
}

function activityTime(date: Date): string {
  return date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

// Only the current person can make a local change, even while the people list loads.
export function localActivityItem(action: string, target: string): AuditItem {
  return { id: crypto.randomUUID(), action, target, byYou: true, at: activityTime(new Date()) };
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
    at: activityTime(new Date(event.createdAt)),
  };
}

export function memberName(email: string): string {
  return email.endsWith("@users.invalid") ? "Workspace owner" : email;
}

export function activityActor(event: AuditItem, members: Array<{ userSub: string; email: string; isYou: boolean }>): string {
  if (event.byYou) return "You";
  if (!event.actorSub) return "";
  const member = members.find((m) => m.userSub === event.actorSub);
  const name = member?.isYou ? "You" : member?.email ? memberName(member.email) : `Member ${event.actorSub.slice(0, 8)}`;
  return event.aiAppName ? `${name} via ${event.aiAppName}` : name;
}
