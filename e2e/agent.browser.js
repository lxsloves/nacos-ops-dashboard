"use strict";

// Optional real browser regression. All traffic targets temporary loopback fixtures.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createDashboard } = require("../server");

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => server.close(done)));
  return "http://127.0.0.1:" + server.address().port;
}

async function dashboardFixture(t, namespace, prefix = "", mqPath = "/ops/mq/") {
  const { chromium } = require("playwright");
  const dir = await mkdtemp(join(tmpdir(), "dashboard-agent-ui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const environmentId = randomUUID(), group = "DEFAULT_GROUP", service = "yueyi-agent";
  const registration = {
    service, ip: "192.0.2.4", port: 8080, cluster: "DEFAULT", version: "v1", healthy: true, enabled: true,
    instanceId: "192.0.2.4#8080#DEFAULT#DEFAULT_GROUP@@yueyi-agent"
  };
  const status = {
    instanceId: randomUUID(), ready: true, routeVersion: "v1", registryStatus: "UP",
    accepted: 2, queued: 1, active: 1, sealed: false
  };
  const writes = [];
  const errors = [];
  let restartOnFinalNacosRead = false;
  const upstream = await listen(t, createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    res.setHeader("Content-Type", "application/json");
    const send = (data) => res.end(JSON.stringify(data));
    if (pathname.includes("/ops/") || pathname === prefix + mqPath + "instances") {
      if (Object.keys(req.headers).some((key) => key.startsWith("x-rollout-"))) errors.push("unexpected rollout headers");
      if (req.method !== (pathname.endsWith("/action") ? "POST" : "GET")) errors.push("wrong method for " + pathname);
      if (req.url !== pathname) errors.push("unexpected query: " + req.url);
    }
    switch (pathname) {
      case "/v1/console/namespaces": return send({ data: [{ namespace }] });
      case "/v1/ns/catalog/services": return send({ serviceList: [service, "DUBBO_GROUP@@" + service] });
      case "/v1/ns/catalog/instances": {
        const dubbo = searchParams.get("groupName") === "DUBBO_GROUP";
        if (restartOnFinalNacosRead && status.sealed) {
          status.instanceId = randomUUID();
          status.sealed = false;
          restartOnFinalNacosRead = false;
        }
        return send({ list: [{ ...registration, port: dubbo ? 20880 : registration.port,
          clusterName: registration.cluster, weight: 1, ephemeral: true, metadata: { version: registration.version } }] });
      }
      case "/v1/ns/instance":
        writes.push([req.method, searchParams.get("groupName"), searchParams.get("port"), searchParams.get("enabled")]);
        registration.enabled = searchParams.get("enabled") === "true";
        return res.end("ok");
      case prefix + mqPath + "instances":
        return send({ code: 200, msg: "", data: { namespace, group, instances: [] } });
      case prefix + "/ops/agent/instances":
        if (mqPath !== "/ops/mq/") errors.push("unexpected request for alias");
        return send({ code: 200, msg: "", data: { namespace, group, instances: [{ ...registration, status }] } });
      case prefix + "/ops/agent/instances/action": {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { action, processId } = JSON.parse(body);
        writes.push([action, processId]);
        status.sealed = action === "SEAL";
        return send({ code: 200, msg: "", data: status });
      }
      default:
        if (!pathname.startsWith("/v3/")) errors.push("unexpected request: " + req.url);
        res.statusCode = 404;
        return send({});
    }
  }));
  const dataFile = join(dir, "dashboard.json");
  await writeFile(dataFile, JSON.stringify({ users: [], environments: [{
    id: environmentId, url: upstream + "/", defaultNamespace: namespace, name: "Demo", production: false, noAuth: true,
    mqRoutes: { [namespace]: upstream + prefix + mqPath }
  }] }));
  const dashboard = await listen(t, createDashboard({ dataFile }));
  const browser = await chromium.launch(process.env.PLAYWRIGHT_BUNDLED_CHROMIUM ? {} : { channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", dialog => { errors.push("unexpected native dialog"); return dialog.dismiss(); });
  await page.goto(dashboard + "/dashboard/?target=" + environmentId);
  await page.fill("#account-username", "local-admin");
  await page.fill("#account-password", randomUUID());
  await page.click("#account-submit");
  await page.locator("#instance-mq-scope").filter({ hasText: namespace }).waitFor();
  return {
    page, browser, dashboard, environmentId, group, registration, status, writes, errors,
    restartAfterSeal() { restartOnFinalNacosRead = true; }
  };
}

async function confirmAgent(page, action) {
  await page.click(`[data-action="agent-${action}"]`);
  await page.click("#agent-confirm-action");
}

test("Agent dialog cancels safely, including Esc after a successful action, and ignores repeat clicks", async t => {
  const { page, registration, status, writes, errors } = await dashboardFixture(t, "demo");
  const dialog = page.locator("#agent-confirm");
  const drain = page.locator('[data-action="agent-drain"]');
  const resume = page.locator('[data-action="agent-resume"]');
  async function cancelBothWays(button) {
    for (const esc of [true, false]) {
      const previous = writes.slice();
      await button.click();
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /Demo · demo/);
      assert.ok((await dialog.innerText()).includes(status.instanceId));
      assert.equal(await dialog.locator("button:focus").innerText(), "取消");
      // The dialog becomes hidden before its asynchronous close event releases the lock.
      await dialog.evaluate(el => {
        el.closedForTest = new Promise(resolve => el.addEventListener("close", () => resolve(true), { once: true }));
      });
      if (esc) await page.keyboard.press("Escape");
      else await dialog.getByText("取消", { exact: true }).click();
      await dialog.evaluate(el => el.closedForTest);
      assert.equal(await dialog.isVisible(), false);
      assert.deepEqual(writes, previous);
    }
  }
  await cancelBothWays(drain);
  assert.equal(registration.enabled, true);
  Object.assign(status, { registryStatus: "DOWN", accepted: 0, queued: 0, active: 0 });
  await drain.evaluate(button => { button.click(); button.click(); });
  await dialog.waitFor();
  await page.locator("#agent-confirm-action").evaluate(button => { button.click(); button.click(); });
  await resume.waitFor();
  assert.deepEqual(writes.map(w => w[0]), ["PUT", "SEAL"]);
  await cancelBothWays(resume);
  assert.equal(status.sealed, true);
  await confirmAgent(page, "resume");
  await drain.waitFor();
  assert.deepEqual(writes.map(w => w[0]), ["PUT", "SEAL", "RESUME"]);
  assert.equal(registration.enabled, false);
  assert.deepEqual(errors, []);
});

test("a failed final browser readback never reports success or retries a command", async t => {
  const { page, status, writes, errors } = await dashboardFixture(t, "demo");
  Object.assign(status, { registryStatus: "DOWN", accepted: 0, queued: 0, active: 0 });
  let failRead = false;
  await page.route("**/agent-api/demo/instances/action", async route => {
    const response = await route.fetch();
    failRead = response.ok();
    await route.fulfill({ response });
  });
  await page.route("**/agent-api/demo/instances", route => {
    if (!failRead) return route.continue();
    failRead = false;
    return route.fulfill({ status: 502, json: { message: "模拟回读失败" } });
  });
  for (const action of ["drain", "resume"]) {
    await confirmAgent(page, action);
    await page.locator("#agent-notice").filter({ hasText: "模拟回读失败" }).waitFor();
    assert.equal(status.sealed, action === "drain");
    assert.match(await page.locator("[data-agent-status]").innerText(), /状态待核对/);
    assert.match(await page.locator("#operation-summary").innerText(), /成功 0.*待确认 1/);
    assert.equal(await page.locator("#operation-history .operation-targets .operation-success").count(), 0);
    if (action === "drain") await page.click('[data-action="refresh"]');
  }
  assert.deepEqual(writes.map(w => w[0]), ["PUT", "SEAL", "RESUME"]);
  assert.deepEqual(errors, []);
});

test("browser drains a single HTTP process, resumes offline, and aborts on identity changes", async (t) => {
  const { page, group, registration, status, writes, errors, restartAfterSeal } = await dashboardFixture(t, "demo");
  const drain = page.locator('[data-action="agent-drain"]');
  const notice = page.locator("#agent-notice");
  const message = (text) => notice.filter({ hasText: text }).waitFor();
  await confirmAgent(page, "drain");
  await message("等待注册下线");
  assert.match(await notice.innerText(), /accepted 2.*queued 1.*active 1/);
  status.registryStatus = "DOWN";
  await message("等待排空");
  assert.deepEqual(writes, [["PUT", group, "8080", "false"]]);
  Object.assign(status, { accepted: 0, queued: 0, active: 0 });
  await message("已停止接单");
  assert.match(await page.locator("[data-agent-status]").innerText(), /已停止接单/);
  await confirmAgent(page, "resume");
  await message("已恢复接单");
  assert.equal(registration.enabled, false);
  assert.deepEqual(writes.slice(1), [["SEAL", status.instanceId], ["RESUME", status.instanceId]]);
  assert.equal(await page.locator("#operation-history .operation-targets .operation-success").count(), 2);

  status.accepted = 1;
  await confirmAgent(page, "drain");
  await message("等待排空");
  status.instanceId = randomUUID();
  status.accepted = 0;
  await message("进程已变更");
  assert.equal(await drain.count(), 0);
  await page.click('[data-action="refresh"]');
  status.accepted = 1;
  await confirmAgent(page, "drain");
  await message("等待排空");
  await page.click("#agent-cancel");
  await message("中止等待");
  assert.equal(writes.length, 3);

  // The same Nacos registration may now point at another process, even after Node confirmed the POST.
  restartAfterSeal();
  status.accepted = 0;
  await page.click('[data-action="refresh"]');
  await confirmAgent(page, "drain");
  await message("进程已变更");
  assert.equal(status.sealed, false);
  assert.equal(writes.length, 4);
  assert.doesNotMatch(await page.locator("[data-agent-status]").innerText(), /已停止接单/);
  assert.match(await page.locator("#operation-summary").innerText(), /成功 0/);

  // Advance the page clock beyond the drain deadline just as the counters reach zero.
  status.accepted = 1;
  await page.click('[data-action="refresh"]');
  await confirmAgent(page, "drain");
  await message("等待排空");
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 601000;
  });
  status.accepted = 0;
  await message("等待排空超时");
  assert.equal(writes.length, 4);
  assert.equal(status.sealed, false);
  assert.deepEqual(errors, []);
});

test("MQ aliases still read MQ but display a clear unsupported message for Agent", async (t) => {
  const { page, writes, errors } = await dashboardFixture(t, "demo", "", "/tools-pre/");
  await page.locator("#agent-notice").filter({ hasText: "不支持推导 Agent 地址" }).waitFor();
  assert.equal(await page.locator('[data-action^="agent-"]').count(), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test("non-production tools-pre allows a writer to toggle Nacos but reserves Agent actions for admins", async (t) => {
  const { page, browser, dashboard, environmentId, group, status, writes, errors } = await dashboardFixture(t, "tools-pre", "/prod-api");
  await page.locator('[data-action="agent-drain"]:enabled').waitFor();
  const credentials = { username: "local-writer", password: randomUUID() };
  const created = await page.request.post(dashboard + "/api/admin/users", { data: credentials });
  assert.equal(created.status(), 201);
  const { user } = await created.json();
  const grant = await page.request.put(dashboard + "/api/admin/users/" + user.id + "/grants", {
    data: { grants: [{ environmentId, permission: "write" }] }
  });
  assert.equal(grant.status(), 200);

  const writer = await browser.newPage();
  writer.setDefaultTimeout(10000);
  writer.on("pageerror", (e) => errors.push(e.message));
  await writer.goto(page.url());
  await writer.fill("#account-username", credentials.username);
  await writer.fill("#account-password", credentials.password);
  await writer.click("#account-submit");
  const row = writer.locator("tr").filter({ has: writer.locator("[data-agent-status]") });
  const assertStatusOnly = async () => {
    await row.locator("[data-agent-status]").filter({ hasText: /accepted 2.*queued 1.*active 1/ }).waitFor();
    assert.equal(await writer.locator('[data-action^="agent-"]').count(), 0);
  };
  await assertStatusOnly();
  await row.locator('[data-action="single-disable"]').click();
  await row.locator('[data-action="single-enable"]:enabled').waitFor();
  await assertStatusOnly();
  await row.locator('[data-action="single-enable"]').click();
  await row.locator('[data-action="single-disable"]:enabled').waitFor();
  await assertStatusOnly();
  assert.deepEqual(writes, [["PUT", group, "8080", "false"], ["PUT", group, "8080", "true"]]);

  await confirmAgent(page, "drain");
  await page.locator("#agent-notice").filter({ hasText: "等待注册下线" }).waitFor();
  Object.assign(status, { registryStatus: "DOWN", accepted: 0, queued: 0, active: 0 });
  await page.locator('[data-action="agent-resume"]:enabled').waitFor();
  await writer.click('[data-action="refresh"]');
  await row.locator("[data-agent-status]").filter({ hasText: "已停止接单" }).waitFor();
  assert.equal(await writer.locator('[data-action^="agent-"]').count(), 0);
  await confirmAgent(page, "resume");
  await page.locator("#agent-notice").filter({ hasText: "已恢复接单" }).waitFor();
  assert.deepEqual(writes.slice(2), [["PUT", group, "8080", "false"], ["SEAL", status.instanceId], ["RESUME", status.instanceId]]);
  assert.deepEqual(errors, []);
});
