import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const KEEP_MS = 5 * 60_000;

/**
 * Reads the AI apps on the list: the link of each app's own document, and the client it is in the user pool.
 * The stack writes the list to one parameter. It cannot be a plain setting of the function: the clients return
 * to the API's own address, so they exist only after the API does.
 */
export function createAppClientReader(params: { region: string; parameterName: string }): () => Promise<Record<string, string>> {
  const ssm = new SSMClient({ region: params.region });
  let kept: { clients: Record<string, string>; until: number } | undefined;
  return async () => {
    if (kept && kept.until > Date.now()) return kept.clients;
    const res = await ssm.send(new GetParameterCommand({ Name: params.parameterName }));
    const parsed: unknown = JSON.parse(res.Parameter?.Value ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length === 0 || Object.values(parsed).some((v) => typeof v !== "string" || v === "")) {
      throw new Error("The list of AI apps is not a map of links to clients.");
    }
    kept = { clients: parsed as Record<string, string>, until: Date.now() + KEEP_MS };
    return kept.clients;
  };
}
