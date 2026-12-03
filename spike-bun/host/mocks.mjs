import http from "node:http";

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}`, port: srv.address().port }));
  });
}
const body = (req) => new Promise((r) => { const b = []; req.on("data", (c) => b.push(c)); req.on("end", () => r(Buffer.concat(b).toString())); });

export const requests = [];

export function typesafeMock() {
  return listen(async (req, res) => {
    const raw = await body(req);
    requests.push({ svc: "typesafe", method: req.method, url: req.url, auth: req.headers.authorization ?? req.headers["x-api-key"] });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/systemone") {
      const { model, questions } = JSON.parse(raw);
      const answers = {};
      for (const [id, q] of Object.entries(questions)) {
        if (q.type === "noul") answers[id] = { type: "noul", noul: 0.87 };
      }
      res.end(JSON.stringify({ model, answers, usage: { input_tokens: 42, output_tokens: 3 } }));
    } else if (req.url === "/v1/models") {
      res.end(JSON.stringify({ models: [{ name: "jev", description: "mock" }] }));
    } else { res.statusCode = 404; res.end("{}"); }
  });
}

export function awsSmMock() {
  const store = new Map([["db/password", "hunter2"], ["api/token", "tok-123"]]);
  return listen(async (req, res) => {
    const raw = await body(req);
    const target = String(req.headers["x-amz-target"] ?? "");
    const op = target.split(".")[1];
    const input = raw ? JSON.parse(raw) : {};
    requests.push({ svc: "secretsmanager", op, signed: String(req.headers.authorization ?? "").startsWith("AWS4-HMAC-SHA256") });
    res.setHeader("content-type", "application/x-amz-json-1.1");
    const arn = (n) => `arn:aws:secretsmanager:us-east-1:000000000000:secret:${n}-AbCdEf`;
    if (op === "GetSecretValue") {
      if (!store.has(input.SecretId)) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ __type: "ResourceNotFoundException", message: "Secrets Manager can't find the specified secret." }));
      }
      return res.end(JSON.stringify({ ARN: arn(input.SecretId), Name: input.SecretId, SecretString: store.get(input.SecretId), VersionId: "v1", VersionStages: ["AWSCURRENT"], CreatedDate: 1.7e9 }));
    }
    if (op === "PutSecretValue") {
      if (!store.has(input.SecretId)) { res.statusCode = 400; return res.end(JSON.stringify({ __type: "ResourceNotFoundException", message: "not found" })); }
      store.set(input.SecretId, input.SecretString);
      return res.end(JSON.stringify({ ARN: arn(input.SecretId), Name: input.SecretId, VersionId: "v2", VersionStages: ["AWSCURRENT"] }));
    }
    if (op === "CreateSecret") {
      store.set(input.Name, input.SecretString);
      return res.end(JSON.stringify({ ARN: arn(input.Name), Name: input.Name, VersionId: "v1" }));
    }
    if (op === "ListSecrets") {
      return res.end(JSON.stringify({ SecretList: [...store.keys()].map((n) => ({ ARN: arn(n), Name: n, Tags: [] })) }));
    }
    res.statusCode = 400;
    res.end(JSON.stringify({ __type: "UnknownOperationException", message: op }));
  });
}
