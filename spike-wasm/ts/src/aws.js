// Minimal AWS SDK v3 probe: GetSecretValue against a local mock endpoint.
import { log, vaultGet } from "swamp:extension/host@0.1.0";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
export function describe() { return JSON.stringify({ type: "@spike/aws-secrets" }); }
export async function execute(method, argsJson) {
  const { endpoint, secretId } = JSON.parse(argsJson);
  try {
    const client = new SecretsManagerClient({
      region: "us-east-1",
      endpoint,
      credentials: { accessKeyId: vaultGet("AWS_ACCESS_KEY_ID") ?? "AKIDEXAMPLE", secretAccessKey: vaultGet("AWS_SECRET_ACCESS_KEY") ?? "dummy" },
      maxAttempts: 1,
    });
    const out = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    log("info", `got secret ${out.Name} version ${out.VersionId}`);
    return JSON.stringify({ name: out.Name, secret: out.SecretString, created: String(out.CreatedDate) });
  } catch (e) {
    throw `${e?.name}: ${e?.message}\n${e?.stack ?? ""}`;
  }
}
