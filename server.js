"use strict";

const { createServer } = require("node:http");
const { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } = require("node:crypto");
const { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const { promisify } = require("node:util");
const { createAgentRollout } = require("./agent-rollout");
const { createTransfer } = require("./transfer");

const deriveKey = promisify(scrypt);
const day = 86400000;
const sessionLifetime = 400 * day;
const cookieName = "nacos_dashboard_session";
const readPaths = new Set([
  "/v3/admin/core/state", "/v3/admin/core/namespace/list", "/v3/admin/ns/service/list",
  "/v3/admin/ns/instance/list", "/v1/console/namespaces", "/v1/ns/catalog/services",
  "/v1/ns/catalog/instances"
]);
const consoleReadPaths = new Map([
  ["/v3/admin/core/namespace/list", "v3/console/core/namespace/list"],
  ["/v3/admin/ns/service/list", "v3/console/ns/service/list"],
  ["/v3/admin/ns/instance/list", "v3/console/ns/instance/list"]
]);
const writePaths = new Set(["/v3/admin/ns/instance/partial", "/v1/ns/instance"]);
const assets = new Map([
  ["/dashboard/", ["index.html", "text/html"]],
  ["/dashboard/agent-ui.js", ["agent-ui.js", "text/javascript"]],
  ["/dashboard/transfer-ui.js", ["transfer-ui.js", "text/javascript"]],
  ["/dashboard/mq.js", ["mq.js", "text/javascript"]]
]);

function fail(status, message, reason) {
  throw Object.assign(new Error(message), { status, reason });
}

function json(response, status, data, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  response.end(JSON.stringify(data));
}

async function body(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65536) fail(413, "请求内容过大");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // Report malformed JSON consistently.
  }
  fail(400, "请求内容须为 JSON 对象");
}

async function passwordRecord(password, salt = randomBytes(16).toString("hex")) {
  const hash = await deriveKey(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
  return { salt, hash: hash.toString("hex") };
}

async function newUser(data, role) {
  const username = typeof data.username === "string" ? data.username.trim() : "";
  if (!/^[\p{L}\p{N}._@-]{2,48}$/u.test(username)) fail(400, "用户名须为 2–48 位字母、数字或 ._@-");
  if (typeof data.password !== "string" || data.password.length < 12 || data.password.length > 128) {
    fail(400, "看板密码须为 12–128 个字符");
  }
  return { id: randomUUID(), username, role, grants: [], password: await passwordRecord(data.password) };
}

function effectivePermission(user, environment) {
  if (user.role === "admin") return "write";
  const permission = user.grants.find((grant) => grant.environmentId === environment.id)?.permission;
  return permission && (environment.production ? "read" : permission);
}

function upstreamUrl(value, nacos = false) {
  if (typeof value !== "string") fail(400, "请输入有效的 HTTP(S) 地址");
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    fail(400, "请输入有效的 HTTP(S) 地址");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    fail(400, "地址须使用 HTTP(S)，且不能包含账号密码");
  }
  if (nacos) {
    if (url.pathname === "/") return `${url.origin}/`;
    if (!/^\/nacos(?:\/|$)/i.test(url.pathname)) fail(400, "请输入 Nacos 根地址或带 /nacos/ 的地址");
    return `${url.origin}/nacos/`;
  }
  if (url.search || url.hash) fail(400, "MQ Gateway 地址不能包含查询参数或片段");
  return url.href.replace(/\/*$/, "/");
}

function mqRouteAddress(value) {
  const address = typeof value === "string" ? value.trim() : "";
  if (!address.startsWith("/")) return upstreamUrl(value);
  const parts = address.replace(/\/$/, "").slice(1).split("/");
  if (parts.some((part) => !/^[A-Za-z0-9_.~-]+$/.test(part) || part === "." || part === "..")) {
    fail(400, "请输入完整的 Gateway URL 或 /tools-pre/ 格式的同源路径");
  }
  return `/${parts.join("/")}/`;
}

function environmentRecord(data, id = randomUUID()) {
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name || name.length > 60 || typeof data.production !== "boolean") fail(400, "请填写环境名称并选择环境类型");
  const defaultNamespace = typeof data.defaultNamespace === "string" ? data.defaultNamespace.trim() : "";
  if (defaultNamespace.length > 128) fail(400, "默认 Namespace ID 不能超过 128 个字符");
  const routes = data.mqRoutes ?? {};
  if (typeof routes !== "object" || !routes || Array.isArray(routes)) fail(400, "MQ 路由须为 Namespace 到 Gateway 的 JSON 对象");
  return {
    id, name, url: upstreamUrl(data.url, true), production: data.production, defaultNamespace,
    mqRoutes: Object.fromEntries(Object.entries(routes).map(([namespace, address]) => {
      if (!/^[\w.-]{1,128}$/.test(namespace)) fail(400, "MQ 路由包含无效 Namespace");
      return [namespace, mqRouteAddress(address)];
    }))
  };
}

function validateConnection(data) {
  if (!data || !["none", "password", "token"].includes(data.mode)) fail(400, "请选择 Nacos 认证方式");
  if (data.mode === "none") return { mode: "none" };
  if (typeof data.secret !== "string" || !data.secret.trim() || data.secret.length > 8192) {
    fail(400, "请输入 Nacos 密码或 Access Token");
  }
  if (data.mode === "password" && (typeof data.username !== "string" || !data.username.trim())) {
    fail(400, "请输入 Nacos 用户名");
  }
  return { mode: data.mode, username: data.username, secret: data.secret };
}

function userView({ id, username, role, grants }) {
  return { id, username, role, grants };
}

function loadManagedMqRoutes(file) {
  let records;
  try {
    records = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if (!Array.isArray(records)) throw new Error("mq-routes.json must contain an array");
  return records.map((record) => {
    if (typeof record?.production !== "boolean" || typeof record.namespace !== "string" || !/^[\w.-]{1,128}$/.test(record.namespace)) {
      throw new Error("mq-routes.json contains an invalid environment type or Namespace");
    }
    return {
      nacosUrl: upstreamUrl(record.nacosUrl, true), production: record.production,
      namespace: record.namespace, base: mqRouteAddress(record.gateway)
    };
  });
}

function createDashboard({ dataFile, secureCookies = false, setupTokenFile, forwardFrom, forwardTo }) {
  function nacosUrl(environment) {
    const url = new URL(environment.url);
    if (url.protocol === "http:" && forwardFrom === url.host && forwardTo) url.host = forwardTo;
    return url;
  }
  mkdirSync(dirname(dataFile), { recursive: true, mode: 0o700 });
  let database;
  try {
    database = JSON.parse(readFileSync(dataFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    database = { users: [], environments: [] };
  }

  let setupToken;
  if (setupTokenFile && !database.users.length) {
    try {
      setupToken = readFileSync(setupTokenFile, "utf8").trim();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      setupToken = randomBytes(24).toString("hex");
      writeFileSync(setupTokenFile, `${setupToken}\n`, { flag: "wx", mode: 0o600 });
    }
    if (!/^[a-f0-9]{48}$/.test(setupToken)) throw new Error("Invalid dashboard setup token");
  }

  const managedMqRoutes = loadManagedMqRoutes(join(dirname(dataFile), "mq-routes.json"));
  const agent = createAgentRollout(requestAgent);
  const transfer = createTransfer({
    queueFile: join(dirname(dataFile), "transfer-queues.json"), nacosUrl, tokenFor,
    async readMq(environment, namespace) {
      const response = await fetchMq(routedMqEndpoint(environment, namespace, "instances"));
      const result = await response.json();
      if (!response.ok || result?.code !== 200 || result.data?.readOnly) fail(409, "无法确认 MQ 实例及操作范围");
      return result.data;
    }
  });

  function deploymentMqRoutes(environment) {
    return Object.fromEntries(managedMqRoutes
      .filter((route) => route.nacosUrl === environment.url && route.production === environment.production)
      .map(({ namespace, base }) => [namespace, base]));
  }

  function mqRoutesFor(environment) {
    return { ...environment.mqRoutes, ...deploymentMqRoutes(environment) };
  }

  function canWriteAgent(user, environment, namespace) {
    return effectivePermission(user, environment) === "write" &&
      (namespace !== "tools-pre" || user.role === "admin");
  }

  const sessionFile = dataFile + ".sessions";
  let sessions = new Map();
  try {
    sessions = new Map(JSON.parse(readFileSync(sessionFile, "utf8")));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  function saveSessions(next) {
    const now = Date.now();
    for (const [key, entry] of next) {
      if (entry.expires <= now) next.delete(key);
    }
    const temporary = sessionFile + "." + process.pid + ".tmp";
    writeFileSync(temporary, JSON.stringify([...next]), { mode: 0o600 });
    renameSync(temporary, sessionFile);
    sessions = next;
  }

  function sessionKey(token) {
    return token && createHash("sha256").update(token).digest("hex");
  }

  const credentials = new Map();
  const consoleRoutes = new WeakMap();
  const attempts = new Map();
  let signingIn = 0;
  let settingUp = false;

  const keyFile = `${dataFile}.key`;

  function connectionKey(create) {
    let key;
    try {
      key = readFileSync(keyFile);
    } catch (error) {
      if (!create || error.code !== "ENOENT") throw error;
      key = randomBytes(32);
      writeFileSync(keyFile, key, { flag: "wx", mode: 0o600 });
    }
    if (key.length !== 32) throw new Error("Invalid connection encryption key");
    return key;
  }

  function connectionContext(environment) {
    return Buffer.from(JSON.stringify([environment.id, environment.url]));
  }

  function setConnectionInfo(environment, connection, remember) {
    environment.authMode = connection.mode;
    environment.noAuth = connection.mode === "none";
    if (environment.noAuth || !remember) return;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", connectionKey(true), iv);
    cipher.setAAD(connectionContext(environment));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(connection), "utf8"), cipher.final()]);
    environment.encryptedConnection = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64")
    };
  }

  for (const environment of database.environments) {
    if (!environment.encryptedConnection) continue;
    try {
      const { iv, tag, ciphertext } = environment.encryptedConnection;
      const decipher = createDecipheriv("aes-256-gcm", connectionKey(false), Buffer.from(iv, "base64"));
      decipher.setAAD(connectionContext(environment));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      const decrypted = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]);
      credentials.set(environment.id, validateConnection(JSON.parse(decrypted.toString("utf8"))));
    } catch {
      // Unreadable credentials stay unavailable until an administrator reconfigures the environment.
    }
  }

  function save(next) {
    const temporary = `${dataFile}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(temporary, dataFile);
    database = next;
  }

  function environmentView(user, environment) {
    const { id, name, production, url, mqRoutes } = environment;
    const routes = mqRoutesFor(environment);
    const agentNamespaces = Object.keys(routes);
    const view = {
      id, name, production, defaultNamespace: environment.defaultNamespace || "",
      permission: effectivePermission(user, environment), configured: environment.noAuth === true || credentials.has(id),
      agentNamespaces,
      agentWriteNamespaces: agentNamespaces.filter((namespace) => canWriteAgent(user, environment, namespace) &&
        supportsAgent(mqEndpoint(environment, routes[namespace], "")))
    };
    if (user.role !== "admin") return view;
    return {
      ...view, url, mqRoutes, managedMqNamespaces: Object.keys(deploymentMqRoutes(environment)),
      authMode: environment.authMode || (environment.noAuth ? "none" : "password"),
      rememberConnection: Boolean(environment.encryptedConnection)
    };
  }

  function sessionToken(request) {
    return request.headers.cookie?.match(/(?:^|;\s*)nacos_dashboard_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  }

  function sessionCookie(token, seconds) {
    return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secureCookies ? "; Secure" : ""}`;
  }

  function login(response, request, user) {
    const next = new Map(sessions);
    next.delete(sessionKey(sessionToken(request)));
    const token = randomBytes(32).toString("hex");
    next.set(sessionKey(token), { userId: user.id, expires: Date.now() + sessionLifetime });
    saveSessions(next);
    json(response, 200, { user: userView(user) }, { "Set-Cookie": sessionCookie(token, sessionLifetime / 1000) });
  }

  async function authenticate(request, response) {
    const ip = request.socket.remoteAddress;
    const now = Date.now();
    for (const [address, attempt] of attempts) {
      if (attempt.expires <= now) attempts.delete(address);
    }
    const attempt = attempts.get(ip) || { count: 0, expires: now + 15 * 60 * 1000 };
    if (attempt.count >= 25 || signingIn >= 4) fail(429, "登录尝试过多，请稍后重试");
    attempt.count += 1;
    attempts.set(ip, attempt);
    signingIn += 1;
    try {
      const data = await body(request);
      const username = typeof data.username === "string" ? data.username.trim().toLowerCase() : "";
      const password = typeof data.password === "string" ? data.password.slice(0, 129) : "";
      const user = database.users.find((item) => item.username.toLowerCase() === username);
      const record = await passwordRecord(password, user?.password.salt || "dashboard-login-invalid-username");
      if (!user || !timingSafeEqual(Buffer.from(record.hash, "hex"), Buffer.from(user.password.hash, "hex"))) {
        fail(401, "用户名或密码错误");
      }
      attempts.delete(ip);
      login(response, request, user);
    } finally {
      signingIn -= 1;
    }
  }

  async function tokenFor(environment, version) {
    if (environment.noAuth === true) return "";
    const connection = credentials.get(environment.id);
    if (!connection) fail(503, "请联系管理员配置此环境的 Nacos 连接");
    if (connection.mode === "none") return "";
    if (connection.mode === "token") return connection.secret;
    if (connection.version === version && connection.token && connection.expires > Date.now()) return connection.token;
    if (connection.pending?.version === version) return connection.pending.result;

    const path = version === 3 ? "v3/auth/user/login" : "v1/auth/users/login";
    const result = (async () => {
      const upstream = await fetch(new URL(path, nacosUrl(environment)), {
        method: "POST", body: new URLSearchParams({ username: connection.username, password: connection.secret }),
        redirect: "error", signal: AbortSignal.timeout(10000)
      });
      const payload = await upstream.json();
      const data = payload.data || payload;
      if (!upstream.ok || typeof data.accessToken !== "string" || !data.accessToken) fail(502, "Nacos 登录失败，请检查连接凭据");
      connection.version = version;
      connection.token = data.accessToken;
      connection.expires = Date.now() + Math.max(0, Number(data.tokenTtl || 300) - 15) * 1000;
      return connection.token;
    })();
    connection.pending = { version, result };
    try {
      return await result;
    } finally {
      if (connection.pending?.result === result) delete connection.pending;
    }
  }

  function mqEndpoint(environment, base, action) {
    return new URL(action, new URL(base, nacosUrl(environment)));
  }

  async function fetchMq(address, options = {}) {
    try {
      return await fetch(address, { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
    } catch (error) {
      if (error.name === "TimeoutError") fail(504, "连接 MQ Gateway 超时，请检查看板容器到上游的网络");
      fail(502, "无法连接 MQ Gateway，请检查地址、端口或上游重定向");
    }
  }

  function routedMqEndpoint(environment, namespace, action) {
    const routes = mqRoutesFor(environment);
    if (!Object.hasOwn(routes, namespace) || !routes[namespace]) {
      fail(404, `当前环境的 Namespace「${namespace}」未配置 MQ Gateway`, "MQ_ROUTE_MISSING");
    }
    return mqEndpoint(environment, routes[namespace], action);
  }

  function supportsAgent(base) {
    return base.pathname.endsWith("/ops/mq/");
  }

  function requestAgent(environment, namespace, action, options) {
    const base = routedMqEndpoint(environment, namespace, "");
    if (!supportsAgent(base)) {
      fail(422, "当前 MQ 路由不支持推导 Agent 地址，请使用以 /ops/mq/ 结尾的 Gateway 路由", "AGENT_ROUTE_UNSUPPORTED");
    }
    base.pathname = base.pathname.replace(/\/ops\/mq\/$/, "/ops/agent/");
    return fetchMq(new URL(action, base), options);
  }

  function authorizedEnvironment(request, user) {
    const environment = database.environments.find((item) => item.id === request.headers["x-dashboard-environment"]);
    if (!environment || !effectivePermission(user, environment)) fail(403, "你没有此环境的访问权限");
    return environment;
  }

  async function detectNacosVersion(environment) {
    const baseUrl = nacosUrl(environment);

    async function probe(path) {
      const response = await fetch(new URL(path, baseUrl), {
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(4000)
      }).catch((error) => {
        if (error.name === "TimeoutError") fail(504, "Nacos 接口连接超时，请检查测试环境网络或转发");
        fail(502, "无法连接 Nacos 接口，请检查环境地址和端口");
      });
      const data = await response.json().catch(() => null);
      return { status: response.status, ok: response.ok, data };
    }

    function isNamespaceResponse(result) {
      if (result.ok && Array.isArray(result.data?.data)) return true;
      // Some gateways return a generic forbidden response for every route.
      // Require a recognizable Nacos auth error before using it as version evidence.
      return [401, 403].includes(result.status) &&
        /user not found|unknown user|invalid token|token expired|no permission/i.test(
          `${result.data?.message || ""} ${result.data?.msg || ""}`
        );
    }

    const state = await probe("v3/admin/core/state");
    if (state.ok && Number(state.data?.code) === 0 && state.data?.data?.version) return 3;
    const v3 = await probe("v3/admin/core/namespace/list");
    if (isNamespaceResponse(v3)) return 3;
    const consoleNamespaces = await probe("v3/console/core/namespace/list");
    if (isNamespaceResponse(consoleNamespaces)) return 3;
    const v2 = await probe("v1/console/namespaces");
    if (isNamespaceResponse(v2)) return 2;
    const statuses = `版本 HTTP ${state.status}、Admin Namespace HTTP ${v3.status}、Console Namespace HTTP ${consoleNamespaces.status}、旧版 Namespace HTTP ${v2.status}`;
    fail(502, `无法识别 Nacos 管理接口（${statuses}）。请确认地址指向 Nacos 管理 API，且根路径或 /nacos/ 与部署一致`);
  }

  async function preserveLegacyInstanceFields(environment, target) {
    const catalog = new URL("v1/ns/catalog/instances", nacosUrl(environment));
    for (const key of ["namespaceId", "groupName", "serviceName", "clusterName", "accessToken"]) {
      if (target.searchParams.has(key)) catalog.searchParams.set(key, target.searchParams.get(key));
    }
    const cluster = catalog.searchParams.get("clusterName") || "DEFAULT";
    catalog.searchParams.set("clusterName", cluster);
    catalog.searchParams.set("pageSize", "500");
    const ip = target.searchParams.get("ip");
    const port = Number(target.searchParams.get("port"));
    const signal = AbortSignal.timeout(12000);
    let scanned = 0;

    for (let page = 1; ; page += 1) {
      catalog.searchParams.set("pageNo", String(page));
      const upstream = await fetch(catalog, { redirect: "error", signal });
      const payload = await upstream.json().catch(() => null);
      const data = payload?.data ?? payload;
      const instances = data?.list ?? data?.pageItems ?? data;
      if (!upstream.ok || Number(payload?.code) >= 400 || !Array.isArray(instances)) {
        fail(502, "无法读取旧版 Nacos 实例详情");
      }
      const matches = instances.filter((instance) => (instance?.ip || instance?.address) === ip &&
        Number(instance.port) === port && (instance.clusterName || instance.cluster || "DEFAULT") === cluster);
      if (matches.length > 1) fail(409, "旧版 Nacos 返回了多个同名实例，无法安全更新");
      if (matches.length === 1) {
        const { weight, ephemeral, metadata, healthy, app } = matches[0];
        if (!Number.isFinite(weight) || typeof ephemeral !== "boolean" || typeof healthy !== "boolean" || !metadata ||
            typeof metadata !== "object" || Array.isArray(metadata)) {
          fail(502, "旧版 Nacos 实例缺少更新所需的字段");
        }
        // The legacy PUT replaces instance properties. Preserve values supplied by Nacos.
        target.searchParams.set("weight", String(weight));
        target.searchParams.set("ephemeral", String(ephemeral));
        target.searchParams.set("metadata", JSON.stringify(metadata));
        target.searchParams.set("healthy", String(healthy));
        if (typeof app === "string" && app) target.searchParams.set("app", app);
        return;
      }
      scanned += instances.length;
      if (!instances.length || scanned >= Number(data?.count ?? data?.totalCount ?? scanned)) {
        fail(404, "旧版 Nacos 实例不存在，请刷新列表");
      }
    }
  }

  async function proxy(request, response, user, url, authorize = () => {}) {
    const isMq = url.pathname.startsWith("/mq-api/");
    const environment = authorizedEnvironment(request, user);
    const permission = effectivePermission(user, environment);
    const method = request.method;
    let target;
    let payload;
    let consolePath;
    let usingConsole = false;
    const headers = {};
    if (isMq) {
      const match = /^\/mq-api\/([\w.-]+)\/(instances(?:\/action)?)$/.exec(url.pathname);
      if (!match) fail(404, "未知 MQ 接口");
      const [, namespace, action] = match;
      const write = action === "instances/action";
      if (method !== (write ? "POST" : "GET")) fail(405, "请求方法不受支持");
      if (write && permission !== "write") fail(403, "当前环境为只读");
      target = routedMqEndpoint(environment, namespace, action);
      if (write) {
        const data = await body(request);
        if (data.namespace !== namespace || !["PAUSE", "RESUME"].includes(data.action)) fail(400, "无效的 MQ 操作范围");
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify({
          namespace, action: data.action, group: data.group, service: data.service,
          instanceId: data.instanceId, version: data.version
        });
      }
    } else {
      const path = url.pathname.slice("/nacos".length);
      const write = writePaths.has(path);
      if (!write && !readPaths.has(path)) fail(404, "未知 Nacos 接口");
      if (method !== (write ? "PUT" : "GET")) fail(405, "请求方法不受支持");
      if (write && permission !== "write") fail(403, "当前环境为只读");
      if (write) {
        const enabled = url.searchParams.getAll("enabled");
        if (enabled.length !== 1 || !["true", "false"].includes(enabled[0])) {
          fail(400, "实例状态 enabled 必须为 true 或 false");
        }
        const port = Number(url.searchParams.get("port"));
        if (!url.searchParams.get("serviceName")?.trim() || !url.searchParams.get("ip")?.trim() ||
            !Number.isInteger(port) || port < 1 || port > 65535) {
          fail(400, "请提供完整的 Nacos 实例标识");
        }
      }
      consolePath = !write && consoleReadPaths.get(path);
      usingConsole = Boolean(consolePath && consoleRoutes.get(environment)?.has(consolePath));
      target = new URL(usingConsole ? consolePath : path.slice(1), nacosUrl(environment));
      for (const key of [
        "namespaceId", "groupName", "serviceName", "clusterName",
        ...(write ? ["ip", "port", "enabled"] : ["pageNo", "pageSize", "hasIpCount", "withInstances"])
      ]) {
        if (url.searchParams.has(key)) target.searchParams.set(key, url.searchParams.get(key));
      }
      if (path !== "/v3/admin/core/state") {
        const version = path.startsWith("/v3/") ? 3 : 1;
        const token = await tokenFor(environment, version);
        if (token && version === 3) headers.accessToken = token;
        if (token && version === 1) target.searchParams.set("accessToken", token);
      }
      if (path === "/v1/ns/instance") await preserveLegacyInstanceFields(environment, target);
      // A grant may have changed during the upstream login or the legacy lookup.
      const latestUser = database.users.find((item) => item.id === user.id);
      const latestEnvironment = database.environments.find((item) => item.id === environment.id);
      const latestPermission = latestEnvironment === environment && latestUser && effectivePermission(latestUser, environment);
      if (!latestPermission || (write && latestPermission !== "write")) fail(403, "环境权限已变化");
    }
    if (isMq && method === "POST") {
      const latestUser = database.users.find((item) => item.id === user.id);
      if (!latestUser || !database.environments.includes(environment) || effectivePermission(latestUser, environment) !== "write") {
        fail(403, "环境权限已变化");
      }
    }
    function sendToUpstream(address) {
      return fetch(address, {
        method, headers, body: payload, redirect: "error", signal: AbortSignal.timeout(12000)
      });
    }

    authorize();
    let upstream = isMq ? await fetchMq(target, { method, headers, body: payload }) : await sendToUpstream(target);
    let text = await upstream.text();
    if (isMq && !upstream.ok && !upstream.headers.get("content-type")?.includes("application/json")) {
      fail(upstream.status, `MQ Gateway 返回 HTTP ${upstream.status}，请核对转发路径`);
    }
    const missingRoute = upstream.status === 404 ||
      (upstream.status === 500 && /No static resource/i.test(text));
    if (missingRoute && consolePath && !usingConsole) {
      const latestUser = database.users.find((item) => item.id === user.id);
      if (!latestUser || !database.environments.includes(environment) || !effectivePermission(latestUser, environment)) {
        fail(403, "环境权限已变化");
      }
      const fallback = new URL(consolePath, nacosUrl(environment));
      fallback.search = target.search;
      upstream = await sendToUpstream(fallback);
      text = await upstream.text();
      if (upstream.ok) {
        const routes = consoleRoutes.get(environment) || new Set();
        routes.add(consolePath);
        consoleRoutes.set(environment, routes);
      }
    }
    if (missingRoute && url.pathname === "/nacos/v3/admin/ns/instance/partial") {
      fail(502, "当前端口未提供 Nacos Admin 实例上下线接口，请使用提供 Admin API 的服务端地址");
    }
    response.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type")?.includes("application/json")
        ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
      "X-Nacos-Upstream": new URL(environment.url).host
    });
    response.end(text);
  }

  const tokenScopes = new Set(["nacos:read", "nacos:write", "mq:read", "mq:write", "agent:read", "agent:write"]);
  const tokenDigest = value => createHash("sha256").update(value).digest("hex");
  const tokenView = ({ digest, ...record }) => record;

  function apiAuthorization(request, url) {
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer nd_")) return;
    const match = /^Bearer (nd_[a-f0-9]{64})$/.exec(authorization);
    if (!match) fail(401, "API Token 无效");
    const digest = tokenDigest(match[1]);
    const record = (database.apiTokens || []).find(item => item.digest === digest);
    const method = request.method;
    const path = url.pathname;
    const write = method !== "GET";
    const operation = /^\/(mq-api|agent-api)\/([\w.-]+)\/instances(\/action)?$/.exec(path);
    const nacos = path.slice("/nacos".length);
    let scope, namespace;
    if (operation && method === (operation[3] ? "POST" : "GET") && !url.search) {
      scope = operation[1].split("-")[0] + (write || (operation[1] === "agent-api" &&
        request.headers["x-dashboard-require-write"] === "1") ? ":write" : ":read");
      namespace = operation[2];
    } else if (path.startsWith("/nacos/") && (write ? method === "PUT" && writePaths.has(nacos) :
      ["/v3/admin/ns/instance/list", "/v3/admin/ns/service/list", "/v1/ns/catalog/services",
        "/v1/ns/catalog/instances"].includes(nacos))) {
      const namespaces = url.searchParams.getAll("namespaceId");
      if (namespaces.length !== 1) fail(400, "API 请求须指定唯一 Namespace");
      namespace = namespaces[0] || "public";
      scope = write ? "nacos:write" : "nacos:read";
    }
    function authorize() {
      if (!record || (record.expiresAt !== null && !(record.expiresAt > Date.now())) || !(database.apiTokens || []).includes(record)) {
        fail(401, "API Token 无效、已撤销或已过期");
      }
      const user = database.users.find(item => item.id === record.userId);
      const env = database.environments.find(item => item.id === record.environmentId);
      const permission = user && env && effectivePermission(user, env);
      if (!scope || !record.scopes.includes(scope) || record.namespace !== namespace ||
          request.headers["x-dashboard-environment"] !== record.environmentId || !permission ||
          (scope.endsWith(":write") && (permission !== "write" || (namespace === "tools-pre" && user.role !== "admin")))) {
        fail(403, "API Token 权限或目标范围不匹配");
      }
      return user;
    }
    const user = authorize();
    return { user, authorize, id: record.id, scope, namespace };
  }

  async function admin(request, response, url, actor) {
    const method = request.method;
    const path = url.pathname;
    if (path === "/api/admin/tokens") {
      const records = database.apiTokens || [];
      if (method === "GET") return json(response, 200, { tokens: records.map(tokenView) });
      if (method === "POST") {
        const data = await body(request);
        const user = database.users.find(item => item.id === data.userId);
        const env = database.environments.find(item => item.id === data.environmentId);
        const permission = user && env && effectivePermission(user, env);
        if (!permission || typeof data.namespace !== "string" || !/^[\w.-]{1,128}$/.test(data.namespace) ||
            !Array.isArray(data.scopes) || !data.scopes.length || !data.scopes.every(scope => tokenScopes.has(scope)) ||
            (data.ttlSeconds !== null && (!Number.isInteger(data.ttlSeconds) ||
              data.ttlSeconds < 1 || data.ttlSeconds > 90 * day / 1000)) ||
            (data.scopes.some(scope => scope.endsWith(":write")) &&
              (permission !== "write" || (data.namespace === "tools-pre" && user.role !== "admin")))) {
          fail(400, "请核对账号、环境、Namespace、权限和有效期");
        }
        const token = "nd_" + randomBytes(32).toString("hex");
        const record = { id: randomUUID(), userId: user.id, environmentId: env.id, namespace: data.namespace,
          scopes: [...new Set(data.scopes)], expiresAt: data.ttlSeconds === null ? null : Date.now() + data.ttlSeconds * 1000, digest: tokenDigest(token) };
        save({ ...database, apiTokens: [...(database.apiTokens || []), record] });
        console.info(JSON.stringify({ event: "api-token-issued", actor: actor.id, tokenId: record.id, userId: record.userId }));
        return json(response, 201, { token, ...tokenView(record) });
      }
    }
    const revoke = /^\/api\/admin\/tokens\/([a-f0-9-]+)$/.exec(path);
    if (revoke && method === "DELETE") {
      const records = database.apiTokens || [];
      if (!records.some(item => item.id === revoke[1])) fail(404, "API Token 不存在");
      save({ ...database, apiTokens: records.filter(item => item.id !== revoke[1]) });
      console.info(JSON.stringify({ event: "api-token-revoked", actor: actor.id, tokenId: revoke[1] }));
      return json(response, 200, { ok: true });
    }
    if (path === "/api/admin/users") {
      if (method === "GET") return json(response, 200, { users: database.users.map(userView) });
      if (method === "POST") {
        const data = await body(request);
        const user = await newUser(data, data.role === "admin" ? "admin" : "user");
        if (database.users.some((item) => item.username.toLowerCase() === user.username.toLowerCase())) {
          fail(409, "用户名已存在");
        }
        save({ ...database, users: [...database.users, user] });
        return json(response, 201, { user: userView(user) });
      }
    }
    const grants = /^\/api\/admin\/users\/([a-f0-9-]+)\/grants$/.exec(path);
    if (grants && method === "PUT") {
      const data = await body(request);
      const user = database.users.find((item) => item.id === grants[1] && item.role === "user");
      if (!user) fail(404, "普通用户不存在");
      if (!Array.isArray(data.grants)) fail(400, "无效的环境授权");
      const next = new Map();
      for (const grant of data.grants) {
        const environment = database.environments.find((item) => item.id === grant?.environmentId);
        if (!environment || !["read", "write"].includes(grant.permission)) fail(400, "无效的环境授权");
        if (environment.production && grant.permission === "write") fail(400, "生产环境只能授予只读权限");
        next.set(environment.id, { environmentId: environment.id, permission: grant.permission });
      }
      const updated = { ...user, grants: [...next.values()] };
      save({ ...database, users: database.users.map((item) => item === user ? updated : item) });
      return json(response, 200, { user: userView(updated) });
    }
    if (path === "/api/admin/environments" && method === "POST") {
      const data = await body(request);
      const environment = environmentRecord(data);
      if (database.environments.some((item) => item.url === environment.url)) fail(409, "该 Nacos 地址已添加，请使用连接设置");
      const connection = validateConnection(data.connection);
      setConnectionInfo(environment, connection, data.connection.remember === true);
      save({ ...database, environments: [...database.environments, environment] });
      credentials.set(environment.id, connection);
      return json(response, 201, { id: environment.id });
    }
    const mqSettings = /^\/api\/admin\/environments\/([a-f0-9-]+)\/mq-route(\/test)?$/.exec(path);
    if (mqSettings && method === (mqSettings[2] ? "POST" : "PUT")) {
      const data = await body(request);
      const current = database.environments.find((item) => item.id === mqSettings[1]);
      if (!current) fail(404, "环境不存在");
      if (typeof data.namespace !== "string" || !/^[\w.-]{1,128}$/.test(data.namespace)) {
        fail(400, "请输入有效的 Namespace");
      }
      const address = mqRouteAddress(data.url);
      if (mqSettings[2]) {
        const upstream = await fetchMq(mqEndpoint(current, address, "instances"));
        if (!upstream.ok) fail(502, `MQ Gateway 返回 HTTP ${upstream.status}，请核对转发路径`);
        const payload = await upstream.json().catch(() => null);
        if (Number(payload?.code) !== 200 || !Array.isArray(payload?.data?.instances)) {
          fail(502, "上游响应不符合 MQ 实例列表格式，请确认地址指向 MQ Gateway");
        }
        const namespace = payload.data.namespace || "public";
        if (namespace !== data.namespace) fail(502, "Gateway 返回的 Namespace 与当前选择不一致");
        return json(response, 200, { namespace, instances: payload.data.instances.length });
      }
      if (Object.hasOwn(deploymentMqRoutes(current), data.namespace)) {
        fail(409, "此 Namespace 的 MQ 路由由部署配置管理");
      }
      const updated = { ...current, mqRoutes: { ...current.mqRoutes, [data.namespace]: address } };
      save({ ...database, environments: database.environments.map((item) => item === current ? updated : item) });
      return json(response, 200, { ok: true });
    }
    const env = /^\/api\/admin\/environments\/([a-f0-9-]+)$/.exec(path);
    if (env) {
      if (method === "PUT") {
        const data = await body(request);
        const previous = database.environments.find((item) => item.id === env[1]);
        if (!previous) fail(404, "环境不存在");
        const environment = environmentRecord(data, previous.id);
        if (environment.url !== previous.url) fail(400, "修改 Nacos 地址需重新添加环境并授权");
        const connection = validateConnection(data.connection);
        setConnectionInfo(environment, connection, data.connection.remember === true);
        const users = environment.production
          ? database.users.map((user) => ({
            ...user, grants: user.grants.map((grant) => grant.environmentId === previous.id
              ? { ...grant, permission: "read" } : grant)
          }))
          : database.users;
        save({ ...database, users, environments: database.environments.map((item) => item === previous ? environment : item) });
        credentials.set(environment.id, connection);
        return json(response, 200, { id: environment.id });
      }
      if (method === "DELETE") {
        save({
          ...database,
          apiTokens: (database.apiTokens || []).filter(item => item.environmentId !== env[1]),
          environments: database.environments.filter((item) => item.id !== env[1]),
          users: database.users.map((user) => ({
            ...user, grants: user.grants.filter((grant) => grant.environmentId !== env[1])
          }))
        });
        credentials.delete(env[1]);
        return json(response, 200, { ok: true });
      }
    }
    fail(404, "未知管理接口");
  }

  return createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "no-referrer");
    try {
      const url = new URL(request.url, "http://localhost");
      const method = request.method;
      const path = url.pathname;
      const origin = request.headers.origin;
      if (request.headers["sec-fetch-site"] === "cross-site" ||
          (origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`)) {
        fail(403, "请求来源不受支持");
      }
      if (method === "GET" && ["/", "/dashboard"].includes(path)) {
        response.writeHead(302, { Location: "/dashboard/" }).end();
        return;
      }
      if (method === "GET" && assets.has(path)) {
        const [file, type] = assets.get(path);
        response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` }).end(readFileSync(join(__dirname, file)));
        return;
      }
      const token = sessionToken(request);
      const key = sessionKey(token);
      const session = sessions.get(key);
      const api = apiAuthorization(request, url);
      if (api) response.once("finish", () => console.info(JSON.stringify({
        event: "api-token", tokenId: api.id, userId: api.user.id, scope: api.scope,
        namespace: api.namespace, environmentId: request.headers["x-dashboard-environment"], status: response.statusCode
      })));
      const user = api?.user || (session?.expires > Date.now() && database.users.find((item) => item.id === session.userId));
      // Keep the same object so concurrent Agent checks still recognize this session.
      if (!api && user && path !== "/api/logout" && session.expires <= Date.now() + sessionLifetime - day) {
        const renewed = { ...session, expires: Date.now() + sessionLifetime };
        saveSessions(new Map(sessions).set(key, renewed));
        session.expires = renewed.expires;
        sessions.set(key, session);
        response.setHeader("Set-Cookie", sessionCookie(token, sessionLifetime / 1000));
      }
      if (path === "/api/session" && method === "GET") {
        return json(response, 200, {
          user: user ? userView(user) : null,
          setupRequired: database.users.length === 0,
          setupTokenRequired: Boolean(setupToken) && database.users.length === 0
        });
      }
      if (path === "/api/setup" && method === "POST") {
        const localHosts = ["localhost", "127.0.0.1", "[::1]"];
        const localAddresses = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
        const host = /^((?:localhost|127\.0\.0\.1|\[::1\]))(?::[0-9]+)?$/i.exec(request.headers.host || "")?.[1];
        const localRequest = localHosts.includes(host?.toLowerCase()) && localAddresses.includes(request.socket.remoteAddress);
        if (!setupTokenFile && !localRequest) fail(403, "请用 localhost 或 127.0.0.1 创建首个管理员");
        if (settingUp || database.users.length) fail(409, "管理员已初始化");
        settingUp = true;
        try {
          const data = await body(request);
          if (setupToken) {
            const candidate = typeof data.setupToken === "string" ? data.setupToken.trim() : "";
            if (!/^[a-f0-9]{48}$/.test(candidate) ||
                !timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(setupToken, "hex"))) {
              fail(403, "初始化码无效，请在服务器读取 dashboard-data/setup-token");
            }
          }
          const user = await newUser(data, "admin");
          save({ ...database, users: [user] });
          if (setupToken) {
            setupToken = undefined;
            try {
              unlinkSync(setupTokenFile);
            } catch (error) {
              if (error.code !== "ENOENT") console.warn("管理员已创建，无法清理失效的初始化码文件");
            }
          }
          return login(response, request, user);
        } finally {
          settingUp = false;
        }
      }
      if (path === "/api/login" && method === "POST") return await authenticate(request, response);
      if (!user) fail(401, "请先登录看板");
      const expectedAccount = request.headers["x-dashboard-account"];
      if (expectedAccount !== undefined && expectedAccount !== user.id) {
        fail(401, "看板会话已变化，请重新登录", "DASHBOARD_ACCOUNT_CHANGED");
      }
      if (path === "/api/logout" && method === "POST") {
        const next = new Map(sessions);
        next.delete(key);
        saveSessions(next);
        return json(response, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
      }
      if (path === "/api/environments" && method === "GET") {
        return json(response, 200, {
          environments: database.environments.filter((item) => effectivePermission(user, item))
            .map((item) => environmentView(user, item))
        });
      }
      if (path === "/api/nacos-version" && method === "GET") {
        const environment = authorizedEnvironment(request, user);
        const version = await detectNacosVersion(environment);
        return json(response, 200, { version });
      }
      if (path.startsWith("/api/admin/")) {
        if (user.role !== "admin") fail(403, "需要管理员权限");
        return await admin(request, response, url, user);
      }
      const transferPath = /^\/transfer-api\/([\w.-]+)$/.exec(path);
      if (transferPath) {
        const namespace = transferPath[1];
        const write = method === "POST";
        if (!write && method !== "GET") fail(405, "请求方法不受支持");
        if (url.search) fail(400, "转存接口不接受查询参数");
        if (expectedAccount !== user.id) fail(401, "请重新确认当前看板账号");
        const site = request.headers["sec-fetch-site"];
        const scheme = secureCookies || request.socket.encrypted ? "https" : "http";
        if ((site && site !== "same-origin") || ((origin || write) && origin !== `${scheme}://${request.headers.host}`)) {
          fail(403, "转存操作仅接受看板同源请求");
        }
        if (write && !/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
          fail(415, "请使用 JSON 提交并发设置");
        }
        const environment = authorizedEnvironment(request, user);
        function authorize() {
          if (response.destroyed) fail(499, "看板请求已断开");
          if (api) api.authorize();
          else if (sessions.get(key) !== session || session.expires <= Date.now()) fail(401, "会话已失效");
          const current = database.users.find(item => item.id === user.id);
          if (!current || !database.environments.includes(environment) || !effectivePermission(current, environment) ||
              (write && current.role !== "admin")) fail(403, "仅授权管理员可调整转存并发");
        }
        authorize();
        routedMqEndpoint(environment, namespace, "instances");
        const command = write ? await body(request) : undefined;
        return json(response, 200, await transfer.run(environment, namespace, user.id, authorize, command));
      }
      const rollout = /^\/agent-api\/([\w.-]+)\/instances(\/action)?$/.exec(path);
      if (rollout) {
        const write = Boolean(rollout[2]);
        // The browser polls during a drain. Stop that workflow on a downgrade to read-only.
        const requireWrite = write || request.headers["x-dashboard-require-write"] === "1";
        if (method !== (write ? "POST" : "GET")) fail(405, "请求方法不受支持");
        if (url.search || (!write && (request.headers["transfer-encoding"] || Number(request.headers["content-length"])))) {
          fail(400, "Agent 接口不接受查询参数或 GET 请求体");
        }
        if (!api && expectedAccount !== user.id) fail(401, "请刷新看板并确认当前账号");
        const site = request.headers["sec-fetch-site"];
        const scheme = secureCookies || request.socket.encrypted ? "https" : "http";
        if (!api && ((site && site !== "same-origin") || ((origin || write) && origin !== `${scheme}://${request.headers.host}`))) {
          fail(403, "Agent 仅接受看板同源请求");
        }
        if (write && !/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
          fail(415, "请使用 JSON 提交 Agent 操作");
        }
        const environment = authorizedEnvironment(request, user);
        function authorize() {
          if (response.destroyed) fail(499, "看板请求已断开");
          if (api) api.authorize();
          else if (sessions.get(key) !== session || session.expires <= Date.now()) fail(401, "会话已失效");
          const current = database.users.find((item) => item.id === user.id);
          if (!current || !database.environments.includes(environment) ||
              !(requireWrite ? canWriteAgent(current, environment, rollout[1]) : effectivePermission(current, environment))) {
            fail(403, "当前环境的 Agent 权限不足或已变化");
          }
        }
        authorize();
        const command = write ? await body(request) : undefined;
        return json(response, 200, await agent.run(environment, rollout[1], user.id, authorize, command));
      }
      if (path.startsWith("/nacos/") || path.startsWith("/mq-api/")) {
        return await proxy(request, response, user, url, api?.authorize);
      }
      fail(404, "页面或接口不存在");
    } catch (error) {
      if (response.headersSent) return response.destroy();
      return json(response, error.status || 502, {
        message: error.status ? error.message : "请求上游或保存配置失败",
        msg: error.status ? error.message : "请求上游或保存配置失败",
        reason: error.reason
      });
    }
  });
}

if (require.main === module) {
  const host = process.env.DASHBOARD_HOST || "127.0.0.1";
  const port = Number(process.env.DASHBOARD_PORT || 18080);
  const dataFile = resolve(process.env.DASHBOARD_DATA_FILE || join(__dirname, ".dashboard-data", "dashboard.json"));
  createDashboard({
    dataFile, secureCookies: process.env.DASHBOARD_SECURE_COOKIES === "1",
    setupTokenFile: process.env.DASHBOARD_SETUP_TOKEN_FILE,
    forwardFrom: process.env.NACOS_FORWARD_FROM, forwardTo: process.env.NACOS_FORWARD_TO
  }).listen(port, host, () => console.log(`Nacos 实例运维 http://${host}:${port}/dashboard/`));
}

module.exports = { createDashboard };
