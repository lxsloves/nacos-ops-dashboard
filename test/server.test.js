"use strict";

const { once } = require("node:events");
const { createServer } = require("node:http");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDashboard } = require("../server");

async function listen(testContext, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  testContext.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("server deployment requires a one-time initialization token", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nacos-dashboard-setup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, "setup-token");
  const origin = await listen(t, createDashboard({ dataFile: join(dir, "dashboard.json"), setupTokenFile: tokenFile }));
  const initial = await (await fetch(origin + "/api/session")).json();
  assert.equal(initial.setupTokenRequired, true);

  const setupToken = (await readFile(tokenFile, "utf8")).trim();
  assert.equal(JSON.stringify(initial).includes(setupToken), false);
  const credentials = { username: "initial-admin", password: "initial-test-password" };
  function setup(data) {
    return fetch(origin + "/api/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
  }

  assert.equal((await setup(credentials)).status, 403);
  assert.equal((await setup({ ...credentials, setupToken: "a".repeat(48) })).status, 403);
  assert.equal((await setup({ ...credentials, setupToken })).status, 200);
  await assert.rejects(readFile(tokenFile), { code: "ENOENT" });
  assert.equal((await setup({ ...credentials, setupToken })).status, 409);
});

test("dashboard scopes Nacos and MQ requests by account, environment, and production policy", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nacos-dashboard-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "dashboard.json");
  const upstreamCalls = [];
  const upstream = await listen(t, createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    upstreamCalls.push({ method: request.method, path: url.pathname, token: request.headers.accesstoken || url.searchParams.get("accessToken"), cookie: request.headers.cookie, pageNo: url.searchParams.get("pageNo") });
    response.setHeader("Content-Type", "application/json");
    if (request.headers.host.startsWith("localhost:") && url.pathname.includes("/v3/")) {
      response.statusCode = 404;
      return response.end(JSON.stringify({ message: "Not Found" }));
    }
    if (url.pathname === "/v3/admin/core/state") {
      response.statusCode = 500;
      return response.end("State endpoint unavailable");
    }
    if (url.pathname === "/nacos/v3/admin/core/state") {
      return response.end(JSON.stringify({ code: 0, data: { version: "3.0.0" } }));
    }
    if (url.pathname === "/v3/admin/core/namespace/list" && !request.headers.accesstoken) {
      response.statusCode = 403;
      return response.end(JSON.stringify({ error: "Forbidden", message: "Code: 401, Message: User not found!" }));
    }
    if (["/v3/admin/core/namespace/list", "/v3/admin/ns/service/list", "/v3/admin/ns/instance/list"].includes(url.pathname)) {
      response.statusCode = 500;
      return response.end(`caused: No static resource ${url.pathname.slice(1)}.;`);
    }
    if (url.pathname === "/v3/console/core/namespace/list") {
      return response.end(JSON.stringify({ code: 0, data: [{ namespace: "test" }] }));
    }
    if (url.pathname === "/v3/console/ns/service/list" || url.pathname === "/v3/console/ns/instance/list") {
      return response.end(JSON.stringify({ code: 0, data: { totalCount: 2, pageItems: [{ name: "mock" }] } }));
    }
    if (url.pathname === "/tools-pre/instances") {
      return response.end(JSON.stringify({ code: 200, data: {
        namespace: "test", group: "DEFAULT_GROUP", instances: [{ status: { state: "RUNNING" } }]
      } }));
    }
    const data = ["/nacos/v3/auth/user/login", "/v3/auth/user/login"].includes(url.pathname)
      ? { accessToken: "fixture-nacos-token", tokenTtl: 600 }
      : [];
    response.end(JSON.stringify({ code: 0, data }));
  }));
  await writeFile(join(dir, "mq-routes.json"), JSON.stringify([
    { nacosUrl: upstream + "/", production: true, namespace: "test", gateway: upstream + "/managed-mq/" },
    { nacosUrl: upstream + "/nacos/", production: true, namespace: "test", gateway: upstream + "/must-not-match/" }
  ]));
  let origin = await listen(t, createDashboard({ dataFile }));

  async function request(path, { method = "GET", data, cookie, env, headers } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(env ? { "X-Dashboard-Environment": env } : {}),
        ...(data ? { "Content-Type": "application/json" } : {}),
        ...headers
      },
      body: data ? JSON.stringify(data) : undefined
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get("Set-Cookie") };
  }

  const adminLogin = { username: "test-admin", password: "admin-test-password" };
  const viewerLogin = { username: "test-viewer", password: "viewer-test-password" };

  assert.equal((await request("/api/environments")).status, 401);
  assert.equal((await request("/nacos/v3/admin/core/state")).status, 401);
  const setup = await request("/api/setup", { method: "POST", data: adminLogin });
  assert.equal(setup.status, 200);
  assert.match(setup.cookie, /HttpOnly; SameSite=Strict/);
  const admin = setup.cookie.split(";")[0];
  assert.equal((await request("/api/setup", { method: "POST", data: adminLogin })).status, 409);
  assert.equal((await request("/api/login", {
    method: "POST", data: { ...viewerLogin, password: "wrong-password" }
  })).status, 401);

  const register = await request("/api/admin/users", { method: "POST", cookie: admin, data: viewerLogin });
  assert.equal(register.status, 201);
  const viewerId = register.data.user.id;
  const signIn = await request("/api/login", { method: "POST", data: viewerLogin });
  const viewer = signIn.cookie.split(";")[0];
  assert.equal((await request("/api/admin/users", { cookie: viewer })).status, 403);

  async function addEnvironment(name, production, prefix, address = upstream, remember = false) {
    const result = await request("/api/admin/environments", {
      method: "POST", cookie: admin, data: {
        name, production, url: address + prefix, defaultNamespace: name === "测试环境" ? "test" : "",
        mqRoutes: name === "测试环境" ? { other: upstream + "/ops/mq/" } : { test: upstream + "/ops/mq/" },
        connection: { mode: "password", username: "mock-nacos-user", secret: "mock-nacos-password", remember }
      }
    });
    assert.equal(result.status, 201);
    return result.data.id;
  }

  const staging = await addEnvironment("测试环境", false, "/nacos/", upstream, true);
  const production = await addEnvironment("模拟生产环境（仅本机）", true, "/");
  const legacy = await addEnvironment("模拟旧版", false, "/nacos/", upstream.replace("127.0.0.1", "localhost"));
  const grantsPath = `/api/admin/users/${viewerId}/grants`;
  const read = "/nacos/v3/admin/ns/instance/list?namespaceId=test";
  const write = "/nacos/v3/admin/ns/instance/partial?namespaceId=test&enabled=false";
  const mqWrite = "/mq-api/test/instances/action";
  const action = { namespace: "test", action: "PAUSE", service: "mock", instanceId: "mock" };

  assert.equal((await request("/api/environments", { cookie: admin })).data.environments.length, 3);
  assert.deepEqual((await request("/api/environments", { cookie: viewer })).data.environments, []);
  assert.equal((await request(read, { cookie: viewer, env: staging })).status, 403);
  assert.equal((await request("/api/nacos-version", { cookie: viewer, env: staging })).status, 403);
  assert.equal(upstreamCalls.length, 0);
  assert.deepEqual((await request("/api/nacos-version", { cookie: admin, env: legacy })).data, { version: 2 });
  assert.deepEqual(upstreamCalls.slice(-4).map(({ path }) => path), [
    "/nacos/v3/admin/core/state", "/nacos/v3/admin/core/namespace/list", "/nacos/v3/console/core/namespace/list", "/nacos/v1/console/namespaces"
  ]);

  async function grant(grants) {
    return request(grantsPath, { method: "PUT", cookie: admin, data: { grants } });
  }

  assert.equal((await grant([{ environmentId: production, permission: "write" }])).status, 400);
  assert.equal((await grant([{ environmentId: staging, permission: "write" }])).status, 200);
  const listing = (await request("/api/environments", { cookie: viewer })).data.environments;
  assert.deepEqual(listing.map(({ id, permission }) => [id, permission]), [[staging, "write"]]);
  assert.equal(listing[0].url, undefined);
  assert.equal(listing[0].defaultNamespace, "test");
  assert.deepEqual((await request("/api/nacos-version", { cookie: viewer, env: staging })).data, { version: 3 });
  assert.equal((await request(read, { cookie: viewer, env: staging })).status, 200);
  assert.deepEqual(upstreamCalls.slice(-2).map(({ path }) => path), [
    "/nacos/v3/auth/user/login", "/nacos/v3/admin/ns/instance/list"
  ]);
  assert.equal(upstreamCalls.at(-1).token, "fixture-nacos-token");
  assert.equal((await request(write, { method: "PUT", cookie: viewer, env: staging })).status, 200);
  const missingMq = await request("/mq-api/test/instances", { cookie: viewer, env: staging });
  assert.equal(missingMq.status, 404);
  assert.equal(missingMq.data.reason, "MQ_ROUTE_MISSING");
  const routePath = `/api/admin/environments/${staging}/mq-route`;
  const testRoute = routePath + "/test";
  const testData = { namespace: "test", url: "/tools-pre/" };
  assert.equal((await request(testRoute, { method: "POST", data: testData, cookie: viewer })).status, 403);
  const trial = await request(testRoute, { method: "POST", data: testData, cookie: admin });
  assert.equal(trial.status, 200);
  assert.deepEqual(trial.data, { namespace: "test", instances: 1 });
  assert.equal(upstreamCalls.at(-1).method, "GET");
  assert.equal(upstreamCalls.at(-1).path, "/tools-pre/instances");
  assert.equal((await request("/mq-api/test/instances", { cookie: viewer, env: staging })).status, 404);
  assert.equal((await request(testRoute, {
    method: "POST", data: { ...testData, namespace: "different" }, cookie: admin
  })).status, 502);
  const route = { namespace: "test", url: upstream + "/ops/mq/" };
  assert.equal((await request(routePath, { method: "PUT", data: route, cookie: viewer })).status, 403);
  assert.equal((await request(routePath, { method: "PUT", data: route, cookie: admin })).status, 200);
  const updatedEnvironment = (await request("/api/environments", { cookie: admin })).data.environments
    .find((environment) => environment.id === staging);
  assert.deepEqual(updatedEnvironment.mqRoutes, { other: route.url, test: route.url });
  assert.equal(updatedEnvironment.rememberConnection, true);
  assert.equal((await request("/mq-api/test/instances", { cookie: viewer, env: staging })).status, 200);
  assert.equal((await request(mqWrite, { method: "POST", data: action, cookie: viewer, env: staging })).status, 200);
  for (const url of ["//other.example/redirect/", "/../tools-pre/", "/tools-pre/?token=x"]) {
    assert.equal((await request(routePath, { method: "PUT", cookie: admin, data: { namespace: "test", url } })).status, 400);
  }
  assert.equal((await request(routePath, { method: "PUT", cookie: admin, data: {
    namespace: "test", url: "/tools-pre"
  } })).status, 200);
  const sameOriginMq = await request("/mq-api/test/instances", { cookie: viewer, env: staging });
  assert.equal(sameOriginMq.data.data.instances[0].status.state, "RUNNING");
  assert.equal(upstreamCalls.at(-1).path, "/tools-pre/instances");
  assert.equal(upstreamCalls.at(-1).token, null);
  assert.equal(upstreamCalls.at(-1).cookie, undefined);
  assert.equal((await request("/nacos/v3/auth/user/login", { method: "POST", cookie: viewer, env: staging })).status, 404);
  assert.equal((await request(write, {
    method: "PUT", cookie: viewer, env: staging,
    headers: { Origin: "https://other.example" }
  })).status, 403);

  assert.equal((await grant([
    { environmentId: staging, permission: "read" },
    { environmentId: production, permission: "read" }
  ])).status, 200);
  const beforeBlockedWrites = upstreamCalls.length;
  for (const environment of [staging, production]) {
    assert.equal((await request(write, { method: "PUT", cookie: viewer, env: environment })).status, 403);
    assert.equal((await request(mqWrite, { method: "POST", data: action, cookie: viewer, env: environment })).status, 403);
    assert.equal((await request(write, { method: "GET", cookie: viewer, env: environment })).status, 405);
  }
  assert.equal(upstreamCalls.length, beforeBlockedWrites);
  assert.equal((await request("/mq-api/test/instances", { cookie: viewer, env: production })).status, 200);
  assert.equal(upstreamCalls.at(-1).path, "/managed-mq/instances");
  assert.equal((await request(`/api/admin/environments/${production}/mq-route`, {
    method: "PUT", cookie: admin, data: route
  })).status, 409);
  const managedEnvironment = (await request("/api/environments", { cookie: admin })).data.environments
    .find((environment) => environment.id === production);
  assert.deepEqual(managedEnvironment.managedMqNamespaces, ["test"]);
  assert.deepEqual((await request("/api/nacos-version", { cookie: viewer, env: production })).data, { version: 3 });
  assert.equal((await request(read, { cookie: viewer, env: production })).status, 200);
  assert.deepEqual(upstreamCalls.slice(-5).map(({ path }) => path), [
    "/v3/admin/core/state", "/v3/admin/core/namespace/list", "/v3/auth/user/login", "/v3/admin/ns/instance/list", "/v3/console/ns/instance/list"
  ]);
  const namespaces = await request("/nacos/v3/admin/core/namespace/list", { cookie: viewer, env: production });
  assert.deepEqual(namespaces.data.data, [{ namespace: "test" }]);
  assert.equal(upstreamCalls.at(-1).path, "/v3/console/core/namespace/list");
  const services = await request("/nacos/v3/admin/ns/service/list?namespaceId=test&pageNo=1&pageSize=500", { cookie: viewer, env: production });
  assert.equal(services.data.data.totalCount, 2);
  assert.equal(upstreamCalls.at(-1).path, "/v3/console/ns/service/list");
  const beforeSecondPage = upstreamCalls.length;
  assert.equal((await request(read + "&pageNo=2&pageSize=500", { cookie: viewer, env: production })).status, 200);
  assert.equal(upstreamCalls.length, beforeSecondPage + 1);
  assert.equal(upstreamCalls.at(-1).path, "/v3/console/ns/instance/list");
  assert.equal(upstreamCalls.at(-1).pageNo, "2");
  assert.equal(upstreamCalls.at(-1).token, "fixture-nacos-token");
  assert.equal((await grant([])).status, 200);
  assert.equal((await request(read, { cookie: viewer, env: production })).status, 403);
  assert.equal((await request("/api/logout", { method: "POST", cookie: viewer })).status, 200);
  assert.equal((await request("/api/environments", { cookie: viewer })).status, 401);
  // A new process restores only explicitly remembered credentials.
  origin = await listen(t, createDashboard({ dataFile }));
  assert.equal((await request("/api/environments", { cookie: admin })).status, 401);
  const secondLogin = await request("/api/login", { method: "POST", data: adminLogin });
  const secondAdmin = secondLogin.cookie.split(";")[0];
  const restored = (await request("/api/environments", { cookie: secondAdmin })).data.environments;
  assert.equal(restored.find(({ id }) => id === staging).configured, true);
  assert.equal(restored.find(({ id }) => id === production).configured, false);
  assert.equal(restored.find(({ id }) => id === staging).encryptedConnection, undefined);
  assert.equal((await request(read, { cookie: secondAdmin, env: staging })).status, 200);
  const database = await readFile(dataFile, "utf8");
  for (const secret of [adminLogin.password, viewerLogin.password, "mock-nacos-password", "mock-nacos-user", "fixture-nacos-token"]) {
    assert.equal(database.includes(secret), false);
  }
});
