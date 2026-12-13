import { describe, expect, it, vi } from "vitest";
import { activityActor, activityItem, localActivityItem } from "./activity.js";

const event = { id: "event", action: "brand.create", targetType: "brand", targetId: "brand", createdAt: "2026-12-14T00:00:00Z" };
const members = [
  { userSub: "owner", email: "owner@example.test", isYou: true },
  { userSub: "member", email: "member@example.test", isYou: false },
];

describe("Activity attribution", () => {
  it("shows You while people load and keeps the same time on refresh", () => {
    vi.useFakeTimers({ now: new Date(event.createdAt) });
    try {
      const local = localActivityItem("brand.create", "Acme");
      expect(activityActor(local, [])).toBe("You");
      expect(local.at).toBe(activityItem(event).at);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the person and app together, even if the person has since left", () => {
    const item = activityItem({ ...event, metadata: { actorSub: "member", aiAppName: "Claude" } });
    expect(activityActor(item, members)).toBe("member@example.test via Claude");
    expect(activityActor(item, [])).toBe("Member member via Claude");
    expect(activityActor({ ...item, actorSub: "owner" }, members)).toBe("You via Claude");
  });

  it("uses the People label for an Owner with a placeholder address", () => {
    const item = activityItem({ ...event, action: "mfa.owner_reset", metadata: { actorSub: "owner" } });
    const owner = { userSub: "owner", email: "demo@users.invalid", isYou: false };
    expect(activityActor(item, [owner])).toBe("Workspace owner");
  });

  it("keeps web, old, system and review link entries free of guessed app names", () => {
    expect(activityActor(activityItem(event), members)).toBe("");
    const web = activityItem({ ...event, metadata: { actorSub: "owner" } });
    expect(activityActor(web, members)).toBe("You");
    const link = activityItem({ ...event, metadata: { shareLabel: "Client review" } });
    expect(link.via).toBe("Client review");
    expect(activityActor(link, members)).toBe("");
    const old = activityItem({ ...event, metadata: { actorSub: "member", aiAppName: 42 } });
    expect(activityActor(old, members)).toBe("member@example.test");
  });
});
