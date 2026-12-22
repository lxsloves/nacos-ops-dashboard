"use strict";

const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { isIP } = require("node:net");
const { readTransferQueues } = require("./transfer-queues");
const { readConcurrency, setConcurrency } = require("./transfer-yaml");

const service = "yueyi-system";
const dataId = "yueyi-system.yml";
const group = "DEFAULT_GROUP";
const metadataKeys = ["appName", "type", "desc", "use", "effect", "schema"];
const digest = (value, algorithm = "sha256") => createHash(algorithm).update(value).digest("hex");

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function loadQueues(file) {
  try {
    const records = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(records)) throw new Error();
    const seen = new Set();
    for (const record of records) {
      const key = JSON.stringify([record.nacosUrl, record.production, record.namespace, record.queueName]);
      if (seen.has(key) || typeof record.production !== "boolean" || !record.namespace ||
          !/^system\.storyboard-transfer\.[\w-]+\.v1$/.test(record.queueName)) throw new Error();
      seen.add(key);
    }
    return records;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error("请检查 transfer-queues.json 的环境和队列配置，不能重复");
  }
}

function registeredNodes(catalog) {
  const services = Array.isArray(catalog) ? catalog : catalog?.serviceList;
  const matches = services?.filter(item => item.serviceName === service && item.groupName === group);
  if (matches?.length !== 1) fail(409, "无法核对 System 注册列表");
  const nodes = Object.entries(matches[0].clusterMap).flatMap(([cluster, entry]) =>
    entry.hosts.map(({ ip, port, metadata }) => {
      if (!cluster || !isIP(ip) || !Number.isInteger(port) || port <= 0 || port > 65535) fail(409, "节点地址无效");
      return { ip, port, cluster, version: typeof metadata?.version === "string" ? metadata.version : null };
    }));
  return nodes.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function checkGateway(data, namespace, nodes) {
  const rows = data?.instances?.filter(row => row.service === service);
  const consistent = data?.namespace === namespace && data.group === group && rows?.length === nodes.length &&
    nodes.every(node => rows.filter(row => row.ip === node.ip && row.port === node.port &&
      row.cluster === node.cluster && (row.version ?? null) === node.version).length === 1);
  if (!consistent) fail(409, "Gateway 与 Nacos 的环境或节点不一致，请刷新");
  if (!rows.some(row => !row.error && !row.status?.error && row.status?.state !== "DISABLED" &&
      row.status?.storyboardTransfer?.enabled === true)) fail(409, "未确认有已启用转存的 System 实例");
}

function createTransfer({ queueFile, nacosUrl, tokenFor, readMq }) {
  const queueRoutes = loadQueues(queueFile);
  const pending = new Set();

  async function snapshot(environment, namespace, authorize) {
    const base = nacosUrl(environment);
    const tenant = namespace === "public" ? "" : namespace;
    const params = { dataId, group, tenant };
    const token = await tokenFor(environment, 1);
    const auth = token ? { accessToken: token } : {};
    async function get(path, query) {
      const url = new URL("v1/" + path, base);
      url.search = new URLSearchParams({ ...query, ...auth });
      const result = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000) });
      if (!result.ok) fail(502, "无法读取 Nacos 配置或注册信息");
      return result.json();
    }
    const [formal, beta, state, catalog] = await Promise.all([
      get("cs/configs", { ...params, show: "all" }),
      get("cs/configs", { ...params, beta: "true" }),
      get("console/server/state", {}).catch(() => null),
      get("ns/catalog/services", { namespaceId: namespace, withInstances: true, pageNo: 1, pageSize: 500,
        serviceNameParam: service, groupNameParam: group, serviceName: service, groupName: group })
    ]);
    authorize();
    function verify(config) {
      if (config?.dataId !== dataId || config.group !== group || config.tenant !== tenant ||
          typeof config.content !== "string" || config.encryptedDataKey) fail(409, "转存配置范围不匹配或不可读");
    }
    verify(formal);
    if (beta?.code !== 200 || !Object.hasOwn(beta, "data")) fail(409, "无法核对灰度配置，暂不可调整");
    const nodes = registeredNodes(catalog);
    let gray = null;
    if (beta.data !== null) {
      verify(beta.data);
      const ips = beta.data.betaIps.split(",").map(ip => ip.trim());
      if (ips.some(ip => !isIP(ip))) fail(409, "无法核对灰度 IP 列表");
      gray = { ips, target: readConcurrency(beta.data.content) ?? 20 };
    }
    const value = readConcurrency(formal.content);
    const metadata = Object.fromEntries(metadataKeys.filter(k => formal[k] != null).map(k => [k, formal[k]]));
    const reason = gray ? "存在 IP 灰度，无法原子保护灰度名单和内容，本配置只读" :
      state?.version !== "2.5.1" ? "当前 Nacos 版本未验证条件写入，仅可查看" :
      !nodes.length ? "没有已注册的 System 节点" :
      !["yaml", "yml", "text"].includes(formal.type) || formal.md5 !== digest(formal.content, "md5")
        ? "配置类型或内容摘要无法核对" : "";
    const revision = digest(JSON.stringify([environment.id, environment.url, environment.production, namespace,
      formal.id, formal.md5, metadata, formal.configTags, gray, nodes]));
    const view = { nodes, target: value ?? 20, defaulted: value === null, gray, reason, revision };

    async function publish(concurrency) {
      let content;
      try { content = setConcurrency(formal.content, concurrency); }
      catch { fail(409, "无法只修改目标字段，请检查转存 YAML"); }
      if (content === formal.content) return content;
      // The formal content CAS does not protect a separately stored IP release.
      const latestBeta = await get("cs/configs", { ...params, beta: "true" });
      if (latestBeta?.code !== 200 || latestBeta.data !== null) fail(409, "灰度状态发生变化，已取消写入");
      authorize();
      const response = await fetch(new URL("v1/cs/configs", base), {
        method: "POST", headers: { casMd5: formal.md5 },
        body: new URLSearchParams({ ...params, ...metadata, content, ...auth }),
        redirect: "error", signal: AbortSignal.timeout(10000)
      });
      if (!response.ok || await response.json() !== true) fail(409, "条件写入未确认，配置可能已变化，请刷新核对");
      return content;
    }
    return { view, publish, content: formal.content, metadata, tags: formal.configTags };
  }

  async function run(environment, namespace, actor, authorize, command) {
    const scope = JSON.stringify([environment.url, namespace]);
    if (!command) {
      const routes = queueRoutes.filter(r => r.nacosUrl === environment.url && r.namespace === namespace &&
        r.production === environment.production);
      const [config, queues] = await Promise.all([
        snapshot(environment, namespace, authorize).then(s => s.view).catch(error => ({
          reason: error.status ? error.message : "无法安全读取转存配置，请检查 Nacos 连接和 YAML"
        })),
        Promise.all(routes.map(readTransferQueues))
      ]);
      authorize();
      return { namespace, group, config, queues };
    }
    const { revision, concurrency } = command;
    if (Object.keys(command).length !== 2 || typeof revision !== "string" ||
        !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 2147483647) {
      fail(400, "请输入 System 支持的正整数（1 到 2147483647）");
    }
    if (pending.has(scope)) fail(409, "该环境正在调整转存并发");
    pending.add(scope);
    const audit = { event: "storyboard-transfer", actor, environmentId: environment.id, namespace, concurrency };
    try {
      const gateway = await readMq(environment, namespace);
      authorize();
      const before = await snapshot(environment, namespace, authorize);
      if (before.view.reason) fail(409, before.view.reason);
      if (before.view.revision !== revision) fail(409, "配置或影响节点已变化，请刷新后重新确认");
      checkGateway(gateway, namespace, before.view.nodes);
      console.info(JSON.stringify({ ...audit, phase: "dispatch", previous: before.view.target }));
      const expected = await before.publish(concurrency);
      const after = await snapshot(environment, namespace, authorize);
      if (after.view.reason || after.content !== expected || after.view.target !== concurrency ||
          after.tags !== before.tags || JSON.stringify(after.metadata) !== JSON.stringify(before.metadata) ||
          JSON.stringify(after.view.nodes) !== JSON.stringify(before.view.nodes)) {
        fail(409, "配置回读或影响范围不一致，请刷新核对");
      }
      console.info(JSON.stringify({ ...audit, phase: "configured" }));
      return { namespace, group, config: after.view };
    } catch (error) {
      console.info(JSON.stringify({ ...audit, phase: "unconfirmed" }));
      if (error.status) throw error;
      fail(502, "未确认转存配置结果，请刷新核对");
    } finally {
      pending.delete(scope);
    }
  }
  return { run };
}

module.exports = { createTransfer };
