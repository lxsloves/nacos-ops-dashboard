"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");

const script = readFileSync(require.resolve("../agent-ui.js"), "utf8");
const service = "yueyi-agent";
const group = "DEFAULT_GROUP";
const namespace = "tools-pre";
const version = "5.4.0";
const ip = "192.0.2.41";
const port = 10415;
const full = ip + "#10415#DEFAULT#DEFAULT_GROUP@@yueyi-agent";
const compact = ip + "#10415##DEFAULT_GROUP@@yueyi-agent";

async function fixture({ nacosId = compact, gatewayId = full, cluster = "DEFAULT", duplicate = false } = {}) {
  const instance = {
    serviceName: service, ip, port, groupName: group, clusterName: cluster, instanceId: nacosId,
    enabled: false, healthy: true, registrationKnown: true, metadata: { version }, key: "one"
  };
  const row = {
    service, ip, port, cluster, version, enabled: false, healthy: true, instanceId: gatewayId,
    status: { instanceId: randomUUID(), ready: true, registryStatus: "DOWN", routeVersion: version,
      accepted: 0, queued: 0, active: 0, sealed: false }
  };
  const calls = [];
  const ctx = {
    AbortController, AbortSignal, document: { getElementById: () => ({ addEventListener() {} }) },
    window: { confirm: () => true }, account: { id: "admin", role: "admin" }, activeEnvironmentId: "demo",
    environments: new Map([["demo", { name: "demo", agentNamespaces: [namespace], agentWriteNamespaces: [namespace] }]]),
    state: { connected: true, instancesNamespace: namespace, instances: [instance], namespaceId: namespace,
      instancesNacosUpstream: "mock", connectionRevision: 1 },
    dashboardHeaders: h => h, checkSession() {}, canWriteEnvironment: () => true,
    switchingEnvironment: false, mq: { isOperating: () => false }, escapeHtml: String, serviceKey: () => service,
    render() {}, renderTable() {}, renderSummary() {}, updateOperationHistory() {}, startOperationItem() {},
    beginOperation: () => ({ items: [{}] }), loadInstancesForService: async () => [instance],
    async fetch(url, options) {
      if (options.method === "POST") {
        const cmd = JSON.parse(options.body);
        calls.push(cmd);
        row.status.sealed = cmd.action === "SEAL";
        return Response.json(row);
      }
      return Response.json({ namespace, group, instances: duplicate ? [row, row] : [row] });
    }
  };
  const ui = runInNewContext(script + "\nagentRollout", ctx);
  await ui.refresh();
  return { row, calls, view: () => ui.view(instance, false), run: action => ui.run(action, instance.key) };
}

test("Agent accepts only the equivalent default cluster spelling and sends the unchanged Gateway ID", async () => {
  for (const [nacosId, gatewayId] of [[compact, full], [full, full], [full, compact]]) {
    const { view, run, calls, row } = await fixture({ nacosId, gatewayId });
    assert.match(view().action || "", /agent-drain/);
    await run("agent-drain");
    assert.match(view().info, /已停止接单/);
    await run("agent-resume");
    assert.deepEqual(calls.map(c => [c.instanceId, c.processId, c.action]), [
      [gatewayId, row.status.instanceId, "SEAL"], [gatewayId, row.status.instanceId, "RESUME"]
    ]);
  }
});

test("Agent refuses ambiguous targets, differing groups, ports, IPs, services and non-default clusters", async () => {
  for (const options of [
    { duplicate: true }, { cluster: "GRAY", gatewayId: full.replace("#DEFAULT#", "#GRAY#") },
    { nacosId: compact.replace(group, "GRAY_GROUP") }, { nacosId: compact.replace(ip, "192.0.2.42") },
    { nacosId: compact.replace("10415", "10416") }, { nacosId: compact.replace(service, "other") },
    { gatewayId: full.replace("#DEFAULT#", "#GRAY#") }, { nacosId: "" }, { nacosId: compact + " " }
  ]) {
    const { view, run, calls } = await fixture(options);
    assert.equal(view().action, undefined);
    await run("agent-drain");
    assert.equal(calls.length, 0);
  }
});

test("Gateway ID and process are pinned after confirmation, even for equivalent registration spellings", async () => {
  for (const field of ["registration", "process"]) {
    const { row, run, calls } = await fixture();
    if (field === "registration") row.instanceId = compact;
    else row.status.instanceId = randomUUID();
    await run("agent-drain");
    assert.equal(calls.length, 0);
  }
});
