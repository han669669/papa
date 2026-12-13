import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openingOrgId, reloadWorkspace, rememberOrgId, workspaceChoices } from "./api-client.js";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe("opening a workspace", () => {
  const active = [{ id: "north" }, { id: "south" }];

  beforeEach(() => {
    vi.stubGlobal("localStorage", storage());
    vi.stubGlobal("sessionStorage", storage());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("distinguishes two workspaces with the default name", () => {
    expect(workspaceChoices([
      { id: "a", name: "My Studio", slug: "north" },
      { id: "b", name: "My Studio", slug: "south" },
      { id: "c", name: "West", slug: "west" },
    ])).toEqual([
      { id: "a", name: "My Studio (north)" },
      { id: "b", name: "My Studio (south)" },
      { id: "c", name: "West" },
    ]);
  });

  it("uses only active memberships, with a new invite ahead of a remembered choice", () => {
    rememberOrgId("south");
    expect(openingOrgId(active, "north")).toBe("north");
    expect(openingOrgId([{ id: "north" }])).toBe("north");
    expect(openingOrgId([])).toBeUndefined();
    expect(openingOrgId([{ id: "new-account" }])).toBe("new-account");
  });

  it("keeps an open tab on its own choice when another tab switches", () => {
    const first = sessionStorage;
    rememberOrgId("south");
    vi.stubGlobal("sessionStorage", storage());
    expect(openingOrgId(active)).toBe("south");
    rememberOrgId("north");
    vi.stubGlobal("sessionStorage", first);
    expect(openingOrgId(active)).toBe("south");
  });

  it("invalidates old responses and saves the destination before resetting the whole document", () => {
    const session = { current: 1 };
    const request = session.current;
    rememberOrgId("north");
    const reload = vi.fn(() => {
      expect(session.current).not.toBe(request);
      expect(openingOrgId(active)).toBe("south");
    });
    vi.stubGlobal("window", { location: { reload } });
    reloadWorkspace(session, "south");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("falls back after closing, and opens a restored or newly created workspace", () => {
    vi.stubGlobal("window", { location: { reload: vi.fn() } });
    const session = { current: 0 };
    rememberOrgId("south");
    reloadWorkspace(session);
    expect(openingOrgId(active.slice(0, 1))).toBe("north");
    reloadWorkspace(session, "south");
    expect(openingOrgId(active)).toBe("south");
    reloadWorkspace(session, "new");
    expect(openingOrgId([...active, { id: "new" }])).toBe("new");
  });
});
