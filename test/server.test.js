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
  const persistentInstance = {
    ip: "192.0.2.12", port: 8080, clusterName: "GRAY", weight: 0.5, ephemeral: false,
    healthy: false, metadata: { release: "stable" }, app: "app-v2"
  };
  const upstream = await listen(t, createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    upstreamCalls.push({
      method: request.method, path: url.pathname, token: request.headers.accesstoken || url.searchParams.get("accessToken"),
      cookie: request.headers.cookie, pageNo: url.searchParams.get("pageNo"), query: Object.fromEntries(url.searchParams)
    });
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
    if (url.pathname === "/nacos/v1/auth/users/login") {
      return response.end(JSON.stringify({ accessToken: "fixture-legacy-token", tokenTtl: 600 }));
    }
    if (url.pathname === "/nacos/v1/ns/catalog/instances") {
      const instance = url.searchParams.get("pageNo") === "1" ? { ...persistentInstance, port: 8081 } : persistentInstance;
      return response.end(JSON.stringify({ list: [instance], count: 2 }));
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
  const writeParams = "namespaceId=test&groupName=GRAY_GROUP&serviceName=mock&clusterName=GRAY&ip=192.0.2.12&port=8080";
  const writeV3 = `/nacos/v3/admin/ns/instance/partial?${writeParams}`;
  const writeV2 = `/nacos/v1/ns/instance?${writeParams}`;
  const write = `${writeV3}&enabled=false`;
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
  const unrelated = "&weight=99&ephemeral=true&healthy=true&app=other&metadata=%7B%22release%22%3A%22other%22%7D";
  const expectedIdentity = Object.fromEntries(new URLSearchParams(writeParams));
  const beforeInvalidWrites = upstreamCalls.length;
  const staleTab = await request(write, {
    method: "PUT", cookie: viewer, env: staging, headers: { "X-Dashboard-Account": setup.data.user.id }
  });
  assert.equal(staleTab.status, 401);
  assert.equal(staleTab.data.reason, "DASHBOARD_ACCOUNT_CHANGED");
  for (const [path, env, cookie] of [[writeV3, staging, viewer], [writeV2, legacy, admin]]) {
    for (const enabled of ["", "&enabled=no", "&enabled=true&enabled=false"]) {
      assert.equal((await request(path + enabled + unrelated, { method: "PUT", cookie, env })).status, 400);
    }
  }
  assert.equal(upstreamCalls.length, beforeInvalidWrites);
  assert.equal((await request(write + unrelated, {
    method: "PUT", cookie: viewer, env: staging, headers: { "X-Dashboard-Account": viewerId }
  })).status, 200);
  assert.deepEqual(upstreamCalls.at(-1).query, { ...expectedIdentity, enabled: "false" });

  assert.equal((await request(writeV2 + "&enabled=true" + unrelated, { method: "PUT", cookie: admin, env: legacy })).status, 200);
  assert.deepEqual(upstreamCalls.slice(-4).map(({ method, path }) => [method, path]), [
    ["POST", "/nacos/v1/auth/users/login"], ["GET", "/nacos/v1/ns/catalog/instances"],
    ["GET", "/nacos/v1/ns/catalog/instances"], ["PUT", "/nacos/v1/ns/instance"]
  ]);
  const catalogScope = {
    namespaceId: "test", groupName: "GRAY_GROUP", serviceName: "mock", clusterName: "GRAY",
    pageSize: "500", accessToken: "fixture-legacy-token"
  };
  assert.deepEqual(upstreamCalls.at(-3).query, { ...catalogScope, pageNo: "1" });
  assert.deepEqual(upstreamCalls.at(-2).query, { ...catalogScope, pageNo: "2" });
  assert.deepEqual(upstreamCalls.at(-1).query, {
    ...expectedIdentity, enabled: "true", weight: "0.5", ephemeral: "false", healthy: "false", app: "app-v2",
    metadata: JSON.stringify(persistentInstance.metadata), accessToken: "fixture-legacy-token"
  });
  const beforeMissingInstance = upstreamCalls.length;
  const missingInstance = writeV2.replace("port=8080", "port=9090") + "&enabled=false";
  assert.equal((await request(missingInstance, { method: "PUT", cookie: admin, env: legacy })).status, 404);
  assert.deepEqual(upstreamCalls.slice(beforeMissingInstance).map(({ method }) => method), ["GET", "GET"]);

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
  // Dashboard sessions survive restart independently of remembered Nacos credentials.
  origin = await listen(t, createDashboard({ dataFile }));
  assert.equal((await request("/api/environments", { cookie: admin })).status, 200);
  assert.equal((await request("/api/environments", { cookie: viewer })).status, 401);
  const stored = await readFile(dataFile + ".sessions", "utf8");
  assert.equal(stored.includes(admin.split("=")[1]), false);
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
  await t.test("API tokens bind account, namespace, environment and operation", async () => {
    const endpoint = "/api/admin/tokens";
    const spec = { userId: viewerId, environmentId: staging, namespace: "test", scopes: ["nacos:read"], ttlSeconds: 300 };
    assert.equal((await request(endpoint, { method: "POST", cookie: viewer, data: spec })).status, 401);
    await request(grantsPath, { method: "PUT", cookie: admin, data: { grants: [{ environmentId: staging, permission: "write" }] } });
    const issued = await request(endpoint, { method: "POST", cookie: admin, data: spec });
    assert.equal(issued.status, 201);
    const headers = { Authorization: "Bearer " + issued.data.token };
    assert.equal((await request(read, { env: staging, headers })).status, 200);
    assert.equal((await request(read + "&namespaceId=other", { env: staging, headers })).status, 400);
    assert.equal((await request(read, { env: production, headers })).status, 403);
    assert.equal((await request(write, { method: "PUT", env: staging, headers })).status, 403);
    assert.equal((await request(endpoint, { cookie: admin, env: staging, headers })).status, 403);
    assert.equal((await readFile(dataFile, "utf8")).includes(issued.data.token), false);
    const listed = await request(endpoint, { cookie: admin });
    assert.equal(listed.data.tokens.length, 1);
    assert.equal("digest" in listed.data.tokens[0] || "token" in listed.data.tokens[0], false);
    assert.equal((await request(endpoint + "/" + issued.data.id, { method: "DELETE", cookie: admin })).status, 200);
    assert.equal((await request(read, { env: staging, headers })).status, 401);
    const permanent = await request(endpoint, { method: "POST", cookie: admin, data: { ...spec, ttlSeconds: null } });
    assert.equal(permanent.status, 201);
    assert.equal(permanent.data.expiresAt, null);
    assert.ok(issued.data.expiresAt > Date.now());
    const permanentHeaders = { Authorization: "Bearer " + permanent.data.token };
    origin = await listen(t, createDashboard({ dataFile }));
    assert.equal((await request(read, { env: staging, headers: permanentHeaders })).status, 200);
    assert.equal((await request(endpoint + "/" + permanent.data.id, { method: "DELETE", cookie: admin })).status, 200);
    assert.equal((await request(read, { env: staging, headers: permanentHeaders })).status, 401);
    await request(grantsPath, { method: "PUT", cookie: admin, data: { grants: [] } });
  });
});

test("active sessions renew beyond 400 days and logout survives restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dashboard-session-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "dashboard.json");
  let origin = await listen(t, createDashboard({ dataFile }));
  const now = Date.now();
  let days = 0;
  t.mock.method(Date, "now", () => now + days * 86400000);
  const setup = await fetch(origin + "/api/setup", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "session-test", password: "mock-session-password" })
  });
  const headers = { Cookie: setup.headers.get("set-cookie").split(";")[0] };
  for (days of [300, 600]) {
    origin = await listen(t, createDashboard({ dataFile }));
    const response = await fetch(origin + "/api/session", { headers });
    assert.match(response.headers.get("set-cookie"), /Max-Age=34560000/);
    assert.equal((await response.json()).user.username, "session-test");
  }
  assert.equal((await fetch(origin + "/api/logout", { method: "POST", headers })).status, 200);
  origin = await listen(t, createDashboard({ dataFile }));
  assert.equal((await (await fetch(origin + "/api/session", { headers })).json()).user, null);
});
