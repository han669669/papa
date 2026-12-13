import { describe, expect, it } from "vitest";
import { activityActor, activityItem } from "./activity.js";

const event = { id: "event", action: "brand.create", targetType: "brand", targetId: "brand", createdAt: "2026-12-14T00:00:00Z" };
const members = [
  { userSub: "owner", email: "owner@example.test", isYou: true },
  { userSub: "member", email: "member@example.test", isYou: false },
];

describe("Activity attribution", () => {
  it("shows the person and app together, even if the person has since left", () => {
    const item = activityItem({ ...event, metadata: { actorSub: "member", aiAppName: "Claude" } });
    expect(activityActor(item, members)).toBe("member@example.test via Claude");
    expect(activityActor(item, [])).toBe("Member member via Claude");
    expect(activityActor({ ...item, actorSub: "owner" }, members)).toBe("You via Claude");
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
