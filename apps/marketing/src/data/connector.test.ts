import { expect, it } from "vitest";
import { CLAUDE_CONNECT_URL, CLAUDE_OWNER_CONNECT_URL } from "./connector";

// Written out in full on purpose: a wrong address here would send a customer's sign-in to another server.
const query = "modal=add-custom-connector&connectorName=Papa.&connectorUrl=https%3A%2F%2Fapi.heypapa.pro%2Fmcp";

it("opens Claude's add-connector dialog with only Papa.'s name and address", () => {
  expect(CLAUDE_CONNECT_URL).toBe(`https://claude.ai/customize/connectors?${query}`);
  expect(CLAUDE_OWNER_CONNECT_URL).toBe(`https://claude.ai/admin-settings/connectors?${query}`);
});
