"use strict";

const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { fixture } = require("../fixtures/transfer");

async function setup(t) {
  const f = await fixture(t);
  async function call(path, data, extra = {}) {
    const response = await fetch(f.origin + path, {
      method: data ? "POST" : "GET", headers: { Origin: f.origin, "Content-Type": "application/json",
        "X-Dashboard-Environment": f.id, ...extra }, body: data && JSON.stringify(data)
    });
    const raw = await response.text();
    assert.equal(raw.includes(f.secret) || raw.includes(f.password), false);
    return { status: response.status, cookie: response.headers.get("set-cookie")?.split(";")[0], data: JSON.parse(raw) };
  }
  const admin = await call("/api/setup", { username: "local-admin", password: randomUUID() });
  const headers = { cookie: admin.cookie, "X-Dashboard-Account": admin.data.user.id };
  function transfer(data, extra, ns = f.namespace) {
    return call("/transfer-api/" + ns, data, { ...headers, ...extra });
  }
  return { ...f, transfer, original: f, headers, call };
}

test("shared queues are queried once, errors stay unknown, CAS preserves other YAML and metadata", async t => {
  const f = await setup(t);
  const { data: { config, queues } } = await f.transfer();
  assert.equal(config.nodes.length, 4);
  assert.deepEqual(queues, [{ queueName: f.queueName, ready: 8, unacknowledged: 3, retry: 5, dead: 0 }]);
  assert.equal(new Set(f.reads).size, 3);
  assert.equal(f.reads.length, 3);
  f.original.noRetry = true;
  assert.equal((await f.transfer()).data.queues[0].retry, null);
  const before = f.config.content;
  const result = await f.transfer({ revision: config.revision, concurrency: 12345 });
  assert.equal(result.status, 200);
  assert.equal(result.data.config.target, 12345);
  assert.equal(f.config.content, before.replace("concurrency: 20", "concurrency: 12345"));
  const { configTags, ...preserved } = f.config;
  assert.deepEqual(f.writes, [preserved]);
  assert.deepEqual(f.errors, []);
});

test("other accounts, wrong origins, environment changes and unsafe input cannot publish", async t => {
  const f = await setup(t);
  const { revision } = (await f.transfer()).data.config;
  const cmd = { revision, concurrency: 25 };
  const credentials = { username: "writer", password: randomUUID() };
  const writer = (await f.call("/api/admin/users", credentials, f.headers)).data.user;
  const login = await f.call("/api/login", credentials);
  const headers = { cookie: login.cookie, "X-Dashboard-Account": writer.id };
  assert.equal((await f.transfer(undefined, headers)).status, 403);
  await fetch(f.origin + "/api/admin/users/" + writer.id + "/grants", { method: "PUT",
    headers: { ...f.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ grants: [{ environmentId: f.id, permission: "write" }] }) });
  assert.equal((await f.transfer(undefined, headers)).status, 200);
  assert.equal((await f.transfer(cmd, headers)).status, 403);
  assert.equal((await f.transfer(cmd, { Origin: "https://other.example" })).status, 403);
  assert.equal((await f.transfer(cmd, { "X-Dashboard-Environment": "unknown" })).status, 403);
  assert.equal((await f.transfer(cmd, { "X-Dashboard-Account": writer.id })).status, 401);
  assert.equal((await f.transfer(cmd, {}, "other")).status, 404);
  for (const concurrency of [0, -1, 1.1, null, "20", 2147483648]) {
    assert.equal((await f.transfer({ revision, concurrency })).status, 400);
  }
  assert.equal((await f.transfer({ ...cmd, content: "override" })).status, 400);
  f.original.gatewayNamespace = "other";
  assert.equal((await f.transfer(cmd)).status, 409);
  assert.equal(f.writes.length, 0);
});

test("IP gray, roster/config drift, disabled consumers and inconclusive readback never report success", async t => {
  const f = await setup(t);
  const cmd = { revision: (await f.transfer()).data.config.revision, concurrency: 1 };
  // Starting a gray release after the initial snapshot must block the final POST.
  f.original.grayOnRead = 2;
  assert.equal((await f.transfer(cmd)).status, 409);
  assert.equal(f.original.gray, true);
  const gray = (await f.transfer()).data.config;
  assert.deepEqual(gray.gray, { ips: ["192.0.2.1", "192.0.2.4"], target: 31 });
  assert.equal((await f.transfer({ ...cmd, revision: gray.revision })).status, 409);
  f.original.gray = false;
  f.original.version = "unknown";
  assert.equal((await f.transfer(cmd)).status, 409);
  f.original.version = null;
  f.config.content += "# changed";
  assert.equal((await f.transfer(cmd)).status, 409);
  cmd.revision = (await f.transfer()).data.config.revision;
  f.nodes.pop();
  assert.equal((await f.transfer(cmd)).status, 409);
  const current = (await f.transfer()).data.config.revision;
  for (const node of f.nodes) node.status.state = "DISABLED";
  assert.equal((await f.transfer({ ...cmd, revision: current })).status, 409);
  assert.equal(f.writes.length, 0);
  f.nodes[0].status.state = "RUNNING";
  f.original.conflict = true;
  assert.equal((await f.transfer({ ...cmd, revision: current })).status, 409);
  f.original.conflict = false;
  f.original.ignore = true;
  assert.equal((await f.transfer({ ...cmd, revision: current })).status, 409);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.errors, []);
});
