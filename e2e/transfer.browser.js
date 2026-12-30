"use strict";

const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture } = require("../fixtures/transfer");

async function start(t) {
  const f = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(6500);
  page.on("pageerror", error => f.errors.push(error.message));
  await page.goto(f.origin + "/dashboard/?target=" + f.id);
  await page.fill("#account-username", "test-admin");
  await page.fill("#account-password", randomUUID());
  await page.click("#account-submit");
  await page.locator("#transfer-edit:enabled").waitFor();
  const row = n => page.locator("tr").filter({ hasText: "192.0.2." + n + ":" });
  const wait = (selector, hasText) => page.locator(selector).filter({ hasText }).waitFor();
  return { f, page, row, wait };
}

test("System dashboard distinguishes real consumers, shared backlog, configured and applied", async t => {
  const { f, page, row, wait } = await start(t);
  assert.match(await row(1).innerText(), /容器目标 20 · 实际消费者 17\s+处理中 2/);
  assert.match(await row(3).innerText(), /旧版或未上报/);
  assert.match(await row(4).innerText(), /未启用/);
  assert.equal(await row(4).locator('[data-action^="mq-"]').count(), 0);
  const queues = await page.innerText("#transfer-queues");
  assert.equal(queues.split(f.queueName).length, 2);
  assert.match(queues, /Ready 8\s*未确认 3\s*重试 5\s*死信 0/);
  await page.click("#transfer-edit");
  assert.equal(await page.locator("#transfer-nodes li").count(), 4);
  assert.match(await page.innerText("#transfer-scope"), /Demo · fixture/);
  await page.fill("#transfer-input", "0");
  await page.click("#transfer-apply");
  await page.click("#transfer-cancel");
  assert.equal(f.writes.length, 0);
  await page.click("#transfer-edit");
  await page.fill("#transfer-input", "37");
  await page.click("#transfer-apply");
  await wait("#transfer-result", "已配置每实例 37");
  await wait("#transfer-config", /普通配置每实例 37.*实际达到目标 0/);
  assert.equal(f.writes.length, 1);
  Object.assign(f.nodes[0].status.storyboardTransfer, { configuredConcurrency: 37, consumerCount: 37 });
  await wait("#transfer-config", "实际达到目标 1 / 2");
  assert.match(await row(1).innerText(), /实际消费者 37/);
  assert.match(await row(2).innerText(), /实际消费者 17/);
  await row(1).locator('[data-action="mq-PAUSE"]').click();
  await page.click("#confirm-action");
  await row(1).getByText("排空中", { exact: true }).waitFor();
  f.nodes[0].status.state = "PAUSED";
  f.nodes[0].status.storyboardTransfer.consumerCount = 0;
  await page.click('[data-action="refresh"]');
  await row(1).locator('[data-action="mq-RESUME"]').waitFor();
  assert.match(await row(1).innerText(), /容器目标 37 · 实际消费者 0/);
  await row(1).locator('[data-action="mq-RESUME"]').click();
  await page.click("#confirm-action");
  await row(1).getByText("消费中", { exact: true }).waitFor();
  assert.deepEqual(f.actions, ["PAUSE", "RESUME"]);
  assert.deepEqual(f.errors, []);
});

test("System dialog rejects stale CAS, gray releases and false acknowledgements", async t => {
  const { f, page, wait } = await start(t);
  f.ignore = true;
  await page.click("#transfer-edit");
  await page.fill("#transfer-input", "51");
  await page.click("#transfer-apply");
  await wait("#transfer-result", "未确认调整");
  await wait("#transfer-config", "普通配置每实例 20");
  await page.click("#transfer-edit");
  await page.fill("#transfer-input", "52");
  f.gray = true;
  await page.click("#transfer-apply");
  await wait("#transfer-config", /IP 灰度每实例 31.*192.0.2.1.*192.0.2.4.*只读/);
  assert.equal(await page.locator("#transfer-edit").isVisible(), false);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.errors, []);
});

test("an in-flight refresh locks the editor and the dialog cannot apply to a changed node set", async t => {
  const { f, page, wait } = await start(t);
  let done;
  const hold = new Promise(resolve => { done = resolve; });
  await page.route("**/mq-api/fixture/instances", async route => {
    await hold;
    await route.continue();
  }, { times: 1 });
  const loading = page.waitForRequest("**/mq-api/fixture/instances");
  await page.click('[data-action="refresh"]');
  await loading;
  assert.equal(await page.isDisabled("#transfer-edit"), true);
  done();
  await page.click("#transfer-edit");
  await page.fill("#transfer-input", "999");
  f.nodes.pop();
  await page.click("#transfer-apply");
  await wait("#transfer-result", "节点已变化");
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.errors, []);
});

test("a non-admin with ordinary MQ write access can see counts but cannot change concurrency", async t => {
  const { f, page } = await start(t);
  const credentials = { username: "fixture-writer", password: randomUUID() };
  const response = await page.request.post(f.origin + "/api/admin/users", { data: credentials });
  const { user } = await response.json();
  const grant = await page.request.put(f.origin + "/api/admin/users/" + user.id + "/grants", {
    data: { grants: [{ environmentId: f.id, permission: "write" }] }
  });
  assert.equal(grant.status(), 200);
  const writer = await page.context().browser().newPage();
  writer.setDefaultTimeout(6500);
  await writer.goto(page.url());
  await writer.fill("#account-username", credentials.username);
  await writer.fill("#account-password", credentials.password);
  await writer.click("#account-submit");
  await writer.locator("#transfer-config").filter({ hasText: "普通配置每实例 20" }).waitFor();
  assert.equal(await writer.isVisible("#transfer-edit"), false);
  assert.equal(await writer.locator('[data-action="mq-PAUSE"]:enabled').count(), 3);
  assert.equal(f.writes.length, 0);
});

test("a paused System node does not keep polling after running consumers reach their target", async t => {
  const { f, page, row, wait } = await start(t);
  f.nodes.splice(2);
  const [running, paused] = f.nodes.map(node => node.status);
  Object.assign(paused, { state: "PAUSED", activeCount: 0 });
  paused.storyboardTransfer.consumerCount = 0;
  await page.click('[data-action="refresh"]');
  await wait("#transfer-config", "暂停 1");
  await page.click("#transfer-edit");
  await page.fill("#transfer-input", "15");
  await page.click("#transfer-apply");
  await wait("#transfer-config", /普通配置每实例 15.*实际达到目标 0 \/ 1/);

  Object.assign(running.storyboardTransfer, { configuredConcurrency: 15, consumerCount: 15 });
  paused.storyboardTransfer.configuredConcurrency = 15;
  await wait("#transfer-config", "实际达到目标 1 / 1");
  assert.match(await page.innerText("#transfer-config"), /暂停 1/);
  await assert.rejects(page.waitForRequest(request =>
    request.method() === "GET" && ["/mq-api/fixture/instances", "/transfer-api/fixture"].includes(new URL(request.url()).pathname),
  { timeout: 3600 }), { name: "TimeoutError" });
  assert.match(await row(2).innerText(), /容器目标 15 · 实际消费者 0/);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.errors, []);
});
