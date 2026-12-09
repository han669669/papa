import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const KEEP_MS = 5 * 60_000;

/**
 * Reads one secret of AWS Secrets Manager by its name, at run time, and keeps it for 5 minutes. The function
 * holds only the name: no secret is a setting of the function. The read goes through the Parameter Store
 * reference to Secrets Manager, with the client this service already has.
 */
export function createSecretReader(params: { region: string; secretName: string }): () => Promise<string> {
  const ssm = new SSMClient({ region: params.region });
  let kept: { value: string; until: number } | undefined;
  return async () => {
    if (kept && kept.until > Date.now()) return kept.value;
    const res = await ssm.send(new GetParameterCommand({ Name: `/aws/reference/secretsmanager/${params.secretName}`, WithDecryption: true }));
    const value = res.Parameter?.Value?.trim();
    if (!value) throw new Error("The secret is empty.");
    kept = { value, until: Date.now() + KEEP_MS };
    return value;
  };
}
