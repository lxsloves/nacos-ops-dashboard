"use strict";

const { randomUUID, createHash } = require("node:crypto");
const { once } = require("node:events");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createDashboard } = require("../server");

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return "http://127.0.0.1:" + server.address().port;
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "dashboard-transfer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID(), namespace = "fixture", group = "DEFAULT_GROUP", service = "yueyi-system";
  const queueName = "system.storyboard-transfer.fixture.v1";
  const password = randomUUID(), secret = randomUUID();
  const config = { dataId: "yueyi-system.yml", tenant: namespace, group, type: "yaml", desc: "example", appName: "System",
    configTags: "test,transfer", use: "fixture", effect: "local", schema: "v1",
    content: "other: " + secret + "\nai:\n  storyboard:\n    transfer:\n      concurrency: 20 # keep\n" };
  const nodes = [1, 2, 3, 4].map(n => ({
    ip: "192.0.2." + n, port: 10405, cluster: "DEFAULT", clusterName: "DEFAULT", service,
    metadata: { version: "v1" }, version: "v1", weight: 1, healthy: true, enabled: true, ephemeral: true,
    instanceId: "node-" + n, status: n === 4 ? { state: "DISABLED", storyboardTransfer: { enabled: false } }
      : n === 3 ? { state: "RUNNING", activeCount: 0 } : { state: "RUNNING", activeCount: 2,
        storyboardTransfer: { enabled: true, configuredConcurrency: 20, consumerCount: 17, queueName } }
  }));
  const writes = [], reads = [], errors = [], actions = [];
  const mock = { config, nodes, namespace, group, queueName, id, writes, reads, errors, actions, password, secret };
  const upstream = await listen(t, createServer(async (req, res) => {
    const { pathname, searchParams: query } = new URL(req.url, "http://localhost");
    const send = data => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data)); };
    if (pathname.startsWith("/broker/api/queues/")) {
      if (req.headers.authorization !== "Basic " + Buffer.from("fixture:" + password).toString("base64")) errors.push("auth");
      if (!pathname.startsWith("/broker/api/queues/%2F/")) errors.push("vhost");
      const name = pathname.split("/").at(-1);
      reads.push(name);
      if (mock.noRetry && name.endsWith(".retry")) { res.statusCode = 503; return send({ password }); }
      return send({ name, vhost: "/", messages_ready: 8, messages_unacknowledged: 3,
        messages: name.endsWith(".dead") ? 0 : 5, password });
    }
    if (req.headers.authorization) errors.push("broker header leaked");
    switch (pathname) {
      case "/v1/console/namespaces": return send({ data: [{ namespace }] });
      case "/v1/console/server/state": return send({ version: mock.version || "2.5.1" });
      case "/v1/ns/catalog/services": return send({ serviceList: [{ groupName: group, serviceName: service,
        clusterMap: { DEFAULT: { hosts: nodes } } }] });
      case "/v1/ns/catalog/instances": return send({ list: nodes });
      case "/v1/cs/configs": {
        const md5 = createHash("md5").update(config.content).digest("hex");
        if (req.method === "GET") {
          if (query.get("tenant") !== namespace || query.get("group") !== group ||
              query.get("dataId") !== config.dataId) errors.push("scope");
          if (query.get("beta") && mock.grayOnRead && --mock.grayOnRead === 0) mock.gray = true;
          if (query.get("beta")) return send({ code: 200, data: mock.gray ? {
            ...config, betaIps: "192.0.2.1,192.0.2.4", content: "ai.storyboard.transfer.concurrency: 31" } : null });
          return send({ ...config, md5 });
        }
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const form = Object.fromEntries(new URLSearchParams(raw));
        writes.push(form);
        if (req.headers.betaips || req.headers.casmd5 !== md5) errors.push("CAS");
        if (mock.conflict) { res.statusCode = 500; return send({ secret }); }
        if (!mock.ignore) config.content = form.content;
        return send(true);
      }
      case "/gateway/ops/mq/instances": return send({ code: 200, data: {
        namespace: mock.gatewayNamespace || namespace, group, instances: nodes } });
      case "/gateway/ops/mq/instances/action": {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const command = JSON.parse(raw);
        actions.push(command.action);
        const { status } = nodes.find(row => row.instanceId === command.instanceId);
        status.state = command.action === "PAUSE" ? "DRAINING" : "RUNNING";
        return send({ code: 200, data: status });
      }
      default:
        if (!pathname.startsWith("/v3/")) errors.push(pathname);
        res.statusCode = 404;
        return send({});
    }
  }));
  const dataFile = join(dir, "dashboard.json");
  const route = { namespace, nacosUrl: upstream + "/", production: false, queueName,
    url: upstream + "/broker", vhost: "/", username: "fixture", password };
  await writeFile(join(dir, "transfer-queues.json"), JSON.stringify([route, { ...route, namespace: "unrelated" }]));
  await writeFile(dataFile, JSON.stringify({ users: [], environments: [{
    id, url: route.nacosUrl, defaultNamespace: namespace, name: "Demo", production: false, noAuth: true,
    mqRoutes: { [namespace]: upstream + "/gateway/ops/mq/" }
  }] }));
  mock.origin = await listen(t, createDashboard({ dataFile }));
  return mock;
}
module.exports = { fixture };
