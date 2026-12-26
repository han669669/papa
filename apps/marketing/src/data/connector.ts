// The one address people connect their AI to. The Claude links below are built from it, so they cannot differ.
export const CONNECTOR_URL = "https://api.heypapa.pro/mcp";

// Claude opens its own "Add custom connector" dialog with the name and address filled in. The person still
// confirms there and then signs in to Papa. The link carries nothing else: no key, no token, no workspace.
// Format: https://claude.com/docs/connectors/building/directory-vs-custom#share-an-install-link
const claudeLink = (path: string) =>
  `https://claude.ai/${path}?${new URLSearchParams({ modal: "add-custom-connector", connectorName: "Papa.", connectorUrl: CONNECTOR_URL })}`;

export const CLAUDE_CONNECT_URL = claudeLink("customize/connectors");
// On a Claude Team or Enterprise plan an Owner adds the connector for everyone, on this page. The section
// above documents it: "Organization Owners can use the same parameters on the admin path", with this address.
export const CLAUDE_OWNER_CONNECT_URL = claudeLink("admin-settings/connectors");
