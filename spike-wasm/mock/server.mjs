// Local mock of TypeSafe /v1/systemone + /v1/models, and a tiny AWS Secrets
// Manager GetSecretValue. Logs every request so denials can be checked.
import http from "node:http";
const port = Number(process.argv[2] ?? 8787);
http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    console.log(`[mock:${port}] ${req.method} ${req.url} auth=${req.headers.authorization?.slice(0, 20)} target=${req.headers["x-amz-target"] ?? ""}`);
    res.setHeader("content-type", "application/json");
    if (req.headers["x-amz-target"] === "secretsmanager.GetSecretValue") {
      const { SecretId } = JSON.parse(body);
      res.setHeader("content-type", "application/x-amz-json-1.1");
      return res.end(JSON.stringify({ ARN: `arn:aws:secretsmanager:us-east-1:000000000000:secret:${SecretId}`, Name: SecretId, SecretString: "s3cr3t-from-mock", VersionId: "v1", CreatedDate: 1700000000 }));
    }
    if (req.url === "/v1/models") return res.end(JSON.stringify({ models: [{ name: "jev-latest", description: "mock" }] }));
    if (req.url === "/v1/systemone") {
      const q = JSON.parse(body).questions;
      const answers = {};
      for (const [id, x] of Object.entries(q)) {
        if (x.type === "noul") answers[id] = { type: "noul", noul: 0.91 };
        if (x.type === "choice") { const k = Object.keys(x.criteria); answers[id] = { type: "choice", choice: k[0], probabilities: Object.fromEntries(k.map((o, i) => [o, i ? 0.1 : 0.9])), confidence: 0.8 }; }
        if (x.type === "score") answers[id] = { type: "score", score: 1.2, legend: Object.fromEntries(x.criteria.map((c, i) => [i, c])), probabilities: { 0: 0.1, 1: 0.6, 2: 0.3 }, confidence: 0.5 };
      }
      return res.end(JSON.stringify({ model: "jev-latest", answers, usage: { input_tokens: 42, output_tokens: 3 } }));
    }
    res.statusCode = 404; res.end("{}");
  });
}).listen(port, "127.0.0.1", () => console.log(`[mock] listening ${port}`));
