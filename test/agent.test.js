"use strict";

const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDashboard } = require("../server");

const path = "/agent-api/lj-test/instances";
const gatewayPath = "/ops/agent/instances";
const proxiedGatewayPath = "/prod-api" + gatewayPath;
const forgedHeaders = {
  "X-Rollout-Actor": "spoof", "X-Rollout-Nonce": "fake", "X-Rollout-Time": "1",
  "X-Rollout-Signature": "fake", Authorization: "Bearer fake"
};
const scope = { namespace: "lj-test", group: "DEFAULT_GROUP" };
const status = {
  instanceId: randomUUID(), ready: true, registryStatus: "DOWN", routeVersion: "v1",
  accepted: 0, queued: 0, active: 0, sealed: false
};
const instance = {
  service: "yueyi-agent", instanceId: "192.0.2.10#8080#DEFAULT#DEFAULT_GROUP@@yueyi-agent",
  ip: "192.0.2.10", port: 8080, cluster: "DEFAULT", version: "v1",
  healthy: true, enabled: false, status, error: null
};
const sealed = { ...instance, status: { ...status, sealed: true } };
const seal = {
  ...scope, service: instance.service, instanceId: instance.instanceId, version: instance.version,
  processId: status.instanceId, action: "SEAL"
};
const resume = { ...seal, action: "RESUME" };
const list = (...instances) => ({ ...scope, instances });
const ok = (data) => ({ code: 200, msg: "", data });

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function verifyGateway(calls, action, target = gatewayPath) {
  assert.deepEqual(calls.map(({ method }) => method), action ? ["GET", "POST", "GET"] : ["GET"]);
  for (const { method, url, headers, body } of calls) {
    assert.equal(url, target + (method === "POST" ? "/action" : ""));
    for (const name of ["cookie", "x-dashboard-account", "x-dashboard-environment", ...Object.keys(forgedHeaders)]) {
      assert.equal(headers[name.toLowerCase()], undefined, name);
    }
    if (method === "POST") {
      assert.match(headers["content-type"], /^application\/json\b/);
      assert.deepEqual(JSON.parse(body), action);
    } else {
      assert.equal(body.length, 0);
    }
  }
}

test("Agent rollout reuses MQ routes and verifies each process transition", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-dashboard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "dashboard.json");
  const calls = [];
  let replies;
  const gateway = await listen(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { method, url, headers } = request;
    calls.push({ method, url, headers, body: Buffer.concat(chunks) });
    const next = replies?.shift();
    const reply = typeof next === "function" ? await next() : next;
    response.writeHead(reply?.http ?? (reply ? 200 : 500), { "Content-Type": "application/json" });
    response.end(JSON.stringify(reply ?? {}));
  }));
  const stage = randomUUID();
  const prod = randomUUID();
  // Force relative routes through the dashboard's Nacos host forwarding.
  const forwardFrom = "127.0.0.1:1";
  const environments = [
    { id: stage, name: "mock-test", production: false, noAuth: true,
      url: `http://${forwardFrom}/nacos/`, mqRoutes: { [scope.namespace]: "/ops/mq/" } },
    { id: prod, name: "mock-prod", production: true, noAuth: true,
      url: gateway + "/", mqRoutes: { [scope.namespace]: gateway + "/shadowed/" } }
  ];
  await writeFile(dataFile, JSON.stringify({ users: [], environments }));
  await writeFile(join(dir, "mq-routes.json"), JSON.stringify([
    { nacosUrl: environments[0].url, production: false, namespace: "tools-pre", gateway: "/tools-pre/ops/mq/" },
    { nacosUrl: environments[1].url, production: true, namespace: scope.namespace, gateway: gateway + "/prod-api/ops/mq/" },
    { nacosUrl: environments[0].url, production: true, namespace: "other", gateway: gateway + "/wrong/" }
  ]));
  const dashboard = createDashboard({ dataFile, forwardFrom, forwardTo: new URL(gateway).host });
  const origin = await listen(t, dashboard);
  const audit = t.mock.method(console, "info", () => {});

  async function request(url, { account, env, data, headers, omit, method = data ? "POST" : "GET" } = {}) {
    const sent = new Headers({
      ...(account && { Cookie: account.cookie, "X-Dashboard-Account": account.id }),
      ...(env && { "X-Dashboard-Environment": env }),
      ...(data && { "Content-Type": "application/json", Origin: origin }),
      ...headers
    });
    if (omit) sent.delete(omit);
    const response = await fetch(origin + url, { method, headers: sent, body: data ? JSON.stringify(data) : undefined });
    const text = await response.text();
    if (url.startsWith("/agent-api/")) assert.ok(!text.includes(gateway));
    return { status: response.status, data: JSON.parse(text), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }

  async function login(username, account) {
    const data = { username, password: "fixture-password" };
    if (account) assert.equal((await request("/api/admin/users", { account, data })).status, 201);
    const result = await request(account ? "/api/login" : "/api/setup", { data });
    assert.equal(result.status, 200);
    return { id: result.data.user.id, cookie: result.cookie };
  }
  const admin = await login("admin", null);
  const user = await login("operator", admin);
  async function grant(permission) {
    const grants = [{ environmentId: stage, permission }, { environmentId: prod, permission: "read" }];
    const result = await request(`/api/admin/users/${user.id}/grants`, { account: admin, method: "PUT", data: { grants } });
    assert.equal(result.status, 200);
  }
  function rollout(data, { endpoint = path, ...options } = {}, ...responses) {
    calls.length = 0;
    replies = responses;
    return request(endpoint + (data ? "/action" : ""), { account: admin, env: stage, data, ...options });
  }

  await t.test("rejects unauthorized, stale, cross-origin and unconfigured calls before forwarding", async () => {
    assert.equal((await rollout(null, { account: user })).status, 403);
    await grant("read");
    for (const env of [stage, prod]) {
      assert.equal((await rollout(seal, { account: user, env })).status, 403);
      assert.equal((await rollout(null, { account: user, env, headers: { "X-Dashboard-Require-Write": "1" } })).status, 403);
      assert.equal(calls.length, 0);
    }
    for (const options of [
      { account: null }, { headers: { "X-Dashboard-Account": user.id } },
      { omit: "X-Dashboard-Account" }, { env: null }, { headers: { "Content-Type": "text/plain" } },
      { headers: { Origin: "https://example.invalid" } }, { omit: "Origin" },
      { headers: { Origin: origin.replace("http:", "https:") } }, { headers: { "Sec-Fetch-Site": "same-site" } }
    ]) {
      const result = await rollout(seal, options);
      assert.ok([400, 401, 403, 415].includes(result.status), JSON.stringify(options));
      assert.equal(calls.length, 0);
    }
    assert.equal((await request(path, { account: admin })).status, 403);
    assert.ok((await rollout(null, { omit: "X-Dashboard-Account" })).status >= 400);
    assert.equal((await request(path + "?gateway=/override", { account: admin, env: stage })).status, 400);
    assert.equal((await request(path + "/action", { account: admin, env: stage })).status, 405);
    assert.equal((await request("/agent-api/other/instances", { account: admin, env: stage })).status, 404);
    assert.equal((await request("/agent-api/other/instances/action", {
      account: admin, env: stage, data: { ...seal, namespace: "other" }
    })).status, 404);
    assert.equal(calls.length, 0);
  });

  await t.test("combines custom and managed MQ namespaces, prefers managed routes and discards browser credentials", async () => {
    for (const account of [admin, user]) {
      const result = await request("/api/environments", { account });
      const [staging, production] = result.data.environments;
      assert.deepEqual(staging.agentNamespaces.sort(), [scope.namespace, "tools-pre"]);
      assert.deepEqual(production.agentNamespaces, [scope.namespace]);
      assert.deepEqual(staging.agentWriteNamespaces.sort(), account === admin ? staging.agentNamespaces : []);
      assert.deepEqual(production.agentWriteNamespaces, account === admin ? production.agentNamespaces : []);
      if (account === user) assert.equal(staging.mqRoutes, undefined);
    }
    for (const env of [stage, prod]) {
      const result = await rollout(null, { account: user, env, headers: forgedHeaders }, ok(list(instance)));
      assert.equal(result.status, 200);
      assert.deepEqual(result.data.instances[0].status, status);
      verifyGateway(calls, null, env === prod ? proxiedGatewayPath : gatewayPath);
    }
  });

  await t.test("custom aliases and non-terminal MQ paths never generate Agent traffic or break MQ", async () => {
    const namespace = "alias";
    const endpoint = "/agent-api/alias/instances";
    for (const alias of ["/tools-pre/", "/ops/mq/extra/", "/myops/mq/", "/ops/MQ/"]) {
      const saved = await request(`/api/admin/environments/${stage}/mq-route`, {
        account: admin, method: "PUT", data: { namespace, url: alias }
      });
      assert.equal(saved.status, 200);
      for (const data of [null, { ...seal, namespace }]) {
        const result = await rollout(data, { endpoint });
        assert.equal(result.status, 422);
        assert.equal(result.data.reason, "AGENT_ROUTE_UNSUPPORTED");
        assert.equal(calls.length, 0);
      }
      replies = [ok({ namespace, instances: [] })];
      const result = await request("/mq-api/alias/instances", { account: admin, env: stage });
      assert.equal(result.status, 200);
      assert.deepEqual(calls.map(({ method, url }) => [method, url]), [["GET", alias + "instances"]]);
    }
  });

  await t.test("keeps healthy rows when another instance has an incompatible status", async () => {
    const legacy = { ...instance, instanceId: "legacy", port: 8081, status: { ...status, accepted: undefined } };
    const result = await rollout(null, {}, ok(list(legacy, instance)));
    assert.equal(result.status, 200);
    assert.equal(result.data.instances[0].status, null);
    assert.ok(result.data.instances[0].error);
    assert.deepEqual(result.data.instances[1].status, status);
  });

  await t.test("tools-pre only allows admins to drain or change Agent state even in a writable non-production environment", async () => {
    await grant("write");
    const view = await request("/api/environments", { account: user });
    assert.deepEqual(view.data.environments[0].agentWriteNamespaces, [scope.namespace]);
    const namespace = "tools-pre";
    const endpoint = "/agent-api/tools-pre/instances";
    const headers = { "X-Dashboard-Require-Write": "1" };
    const snapshot = (row) => ok({ ...list(row), namespace });
    const action = { ...seal, namespace };
    const target = "/tools-pre" + gatewayPath;
    assert.equal((await rollout(null, { account: user, endpoint }, snapshot(instance))).status, 200);
    verifyGateway(calls, null, target);
    assert.equal((await rollout(null, { account: user, endpoint, headers })).status, 403);
    assert.equal(calls.length, 0);
    for (const command of [action, { ...resume, namespace }]) {
      assert.equal((await rollout(command, { account: user, endpoint })).status, 403);
      assert.equal(calls.length, 0);
    }
    assert.equal((await rollout(null, { endpoint, headers }, snapshot(instance))).status, 200);
    verifyGateway(calls, null, target);
    const result = await rollout(action, { endpoint }, snapshot(instance), ok(sealed.status), snapshot(sealed));
    assert.equal(result.status, 200);
    verifyGateway(calls, action, target);

    calls.length = 0;
    replies = [ok({}), ok({})];
    const mq = await request("/mq-api/tools-pre/instances/action", {
      account: user, env: stage, data: { namespace, service: "mock", instanceId: "mock", action: "PAUSE" }
    });
    assert.equal(mq.status, 200);
    const update = "/nacos/v3/admin/ns/instance/partial?namespaceId=tools-pre&serviceName=mock&ip=192.0.2.10&port=8080&enabled=false";
    assert.equal((await request(update, { account: user, env: stage, method: "PUT" })).status, 200);
    assert.deepEqual(calls.map(({ method, url }) => [method, url.split("?")[0]]), [
      ["POST", "/tools-pre/ops/mq/instances/action"], ["PUT", "/nacos/v3/admin/ns/instance/partial"]
    ]);
  });

  await t.test("takes the HTTP group from Gateway and rejects mismatched groups or Dubbo", async () => {
    const group = "GRAY_GROUP";
    const snapshot = (row) => ok({ ...list(row), group });
    const action = { ...seal, group };
    const read = await rollout(null, {}, snapshot(instance));
    assert.equal(read.status, 200);
    assert.equal(read.data.group, group);
    const mismatch = await rollout(action, {}, ok(list(instance)));
    assert.equal(mismatch.status, 409);
    assert.deepEqual(calls.map((call) => call.method), ["GET"]);
    const changed = await rollout(action, {}, snapshot(instance), ok(sealed.status), ok(list(sealed)));
    assert.equal(changed.status, 409);
    verifyGateway(calls, action);
    const dubbo = ok({ ...list(instance), group: "DUBBO_GROUP" });
    assert.ok((await rollout(null, {}, dubbo)).status >= 400);
    assert.ok((await rollout({ ...seal, group: "DUBBO_GROUP" }, {}, dubbo)).status >= 400);
    assert.ok(!calls.some((call) => call.method === "POST"));
  });

  await t.test("admin seals one process in production and an authorized test operator resumes offline", async () => {
    await grant("write");
    for (const [env, account, action, before, after] of [
      [prod, admin, seal, instance, sealed], [stage, user, resume, sealed, instance]
    ]) {
      audit.mock.resetCalls();
      const result = await rollout(action, { account, env, headers: forgedHeaders }, ok(list(before)), ok(after.status), ok(list(after)));
      assert.equal(result.status, 200);
      assert.equal(result.data.enabled, false);
      assert.deepEqual(result.data.status, after.status);
      verifyGateway(calls, action, env === prod ? proxiedGatewayPath : gatewayPath);
      const entries = audit.mock.calls.map((call) => JSON.parse(call.arguments[0]));
      assert.deepEqual(entries.map((entry) => entry.phase), ["dispatch", "confirmed"]);
      for (const entry of entries) {
        assert.equal(entry.actor, account.id);
        assert.equal(entry.action, action.action);
        assert.equal(entry.processId, action.processId);
        assert.equal(entry.environmentId, env);
        assert.equal(entry.namespace, scope.namespace);
        assert.equal(entry.instanceId, instance.instanceId);
      }
    }
  });

  await t.test("refuses input outside the single-agent contract", async () => {
    for (const changes of [
      { namespace: "other" }, { service: "yueyi-system" }, { action: "PAUSE" },
      { processId: undefined }, { processId: "legacy" }, { version: undefined }, { gateway: gateway + "/untrusted" }
    ]) {
      const result = await rollout({ ...seal, ...changes }, {}, ok(list(instance)));
      assert.ok(result.status >= 400);
      assert.equal(calls.length, 0);
    }
  });

  await t.test("rechecks the user's grant between Gateway preflight and action", async () => {
    await grant("write");
    const result = await rollout(seal, { account: user }, async () => {
      await grant("read");
      return ok(list(instance));
    });
    assert.equal(result.status, 403);
    assert.deepEqual(calls.map((call) => call.method), ["GET"]);
  });

  await t.test("rejects concurrent commands for the same instance", async () => {
    let duplicate;
    const result = await rollout(seal, {}, async () => {
      duplicate = await request(path + "/action", { account: admin, env: stage, data: seal });
      return ok(list(instance));
    }, ok(sealed.status), ok(list(sealed)));
    assert.equal(duplicate.status, 409);
    assert.equal(result.status, 200);
    assert.deepEqual(calls.map((call) => call.method), ["GET", "POST", "GET"]);
  });

  await t.test("does not dispatch a command after the dashboard client disconnects during preflight", { timeout: 3000 }, async () => {
    const finished = Promise.withResolvers();
    audit.mock.mockImplementationOnce((entry) => finished.resolve(JSON.parse(entry)));
    let client;
    dashboard.once("request", (_request, response) => { client = response; });
    const disconnected = rollout(seal, {}, () => {
      client.destroy();
      return ok(list(instance));
    });
    await assert.rejects(disconnected);
    const event = await finished.promise;
    assert.equal(event.phase, "unconfirmed");
    assert.equal(event.status, 499);
    assert.deepEqual(calls.map((call) => call.method), ["GET"]);
  });

  await t.test("requires the same healthy, offline, empty process both before and after SEAL", async () => {
    for (const changes of [
      { enabled: true }, { healthy: false }, { version: "v2" }, { instanceId: "other" },
      { status: null, error: "legacy agent" },
      ...[{ instanceId: randomUUID() }, { ready: false }, { registryStatus: "UP" }, { registryStatus: "UNKNOWN" },
        { routeVersion: "v2" },
        { accepted: 1 }, { queued: 1 }, { active: 1 }, { active: undefined }, { queued: "0" }]
        .map((fields) => ({ status: { ...status, ...fields } }))
    ]) {
      const before = { ...instance, ...changes };
      const after = { ...before, status: before.status && { ...before.status, sealed: true } };
      const rejected = await rollout(seal, {}, ok(list(before)));
      assert.ok(rejected.status >= 400, JSON.stringify(changes));
      assert.deepEqual(calls.map((call) => call.method), ["GET"], JSON.stringify(changes));
      const stale = await rollout(seal, {}, ok(list(instance)), ok(sealed.status), ok(list(after)));
      assert.ok(stale.status >= 400, JSON.stringify(changes));
      assert.deepEqual(calls.map((call) => call.method), ["GET", "POST", "GET"]);
    }
  });

  await t.test("rejects inconsistent scope, ambiguous identity, conflicts and malformed action replies", async () => {
    for (const data of [
      { ...list(instance), namespace: "other" }, { ...list(instance), group: "other" }, list(instance, instance), list()
    ]) {
      const result = await rollout(seal, {}, ok(data));
      assert.ok(result.status >= 400);
      assert.deepEqual(calls.map((call) => call.method), ["GET"]);
    }
    for (const reply of [
      { http: 409, code: 409 }, { http: 502, ...ok(sealed.status) }, { code: 409, data: sealed.status },
      { code: 200 }, { code: 200, data: sealed.status }, ok({ ...sealed.status, instanceId: randomUUID() }), ok({ ...sealed.status, sealed: undefined })
    ]) {
      const result = await rollout(seal, {}, ok(list(instance)), reply, ok(list(sealed)));
      assert.ok(result.status >= 400);
      if (reply.code === 409) assert.equal(result.status, 409);
      assert.deepEqual(calls.map((call) => call.method), ["GET", "POST"]);
    }
  });

  await t.test("never reports success from the action acknowledgement alone", async () => {
    for (const [action, before, after] of [[seal, instance, sealed], [resume, sealed, instance]]) {
      for (const readback of [ok(list(before)), { code: 500 }, ok(list({ ...after, status: { ...after.status, instanceId: randomUUID() } }))]) {
        const result = await rollout(action, {}, ok(list(before)), ok(after.status), readback);
        assert.ok(result.status >= 400);
        assert.deepEqual(calls.map((call) => call.method), ["GET", "POST", "GET"]);
      }
    }
  });
});
