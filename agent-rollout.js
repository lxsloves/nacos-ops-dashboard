"use strict";

const { isIP } = require("node:net");

const service = "yueyi-agent";
const commandFields = ["namespace", "group", "service", "instanceId", "version", "processId", "action"];
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function label(value) {
  return typeof value === "string" && value.length <= 512 && value.trim() !== "" && !/[\x00-\x1f]/.test(value);
}

function statusView(status) {
  if (!status || typeof status.instanceId !== "string" || !uuid.test(status.instanceId) ||
      typeof status.ready !== "boolean" || typeof status.sealed !== "boolean" ||
      !["UP", "DOWN", "UNKNOWN"].includes(status.registryStatus) || !label(status.routeVersion) ||
      ![status.accepted, status.queued, status.active].every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  const { instanceId, ready, registryStatus, routeVersion, accepted, queued, active, sealed } = status;
  return { instanceId, ready, registryStatus, routeVersion, accepted, queued, active, sealed };
}

function instanceView(row) {
  if (row?.service !== service || !label(row.instanceId) || !isIP(row.ip) ||
      !Number.isInteger(row.port) || row.port < 1 || row.port > 65535 || !label(row.cluster) ||
      typeof row.healthy !== "boolean" || typeof row.enabled !== "boolean") {
    fail(502, "Gateway 返回的 Agent 注册信息不完整");
  }
  const { instanceId, ip, port, cluster, version, healthy, enabled } = row;
  const status = !row.error && label(version) ? statusView(row.status) : null;
  // Keep one unsupported instance from blocking the other rows. Never echo arbitrary upstream bodies.
  const error = status ? null : label(row.error) ? row.error : "Agent 状态不完整或版本不兼容";
  return { service, instanceId, ip, port, cluster, version, healthy, enabled, status, error };
}

function verifyStatus(status, command, after) {
  const seal = command.action === "SEAL";
  if (!status || status.instanceId !== command.processId || status.routeVersion !== command.version ||
      !status.ready || status.registryStatus === "UNKNOWN" || status.sealed !== (after ? seal : !seal)) {
    fail(409, "Agent 进程、版本或接单状态已变化或不可用，请刷新核对");
  }
  if (seal && (status.registryStatus !== "DOWN" || status.accepted || status.queued || status.active)) {
    fail(409, "Agent 尚未确认下线或仍有未完成的对话，请重新核对");
  }
}

function verifyTarget(list, command, after) {
  const rows = list.instances.filter((row) => row.instanceId === command.instanceId);
  const row = rows[0];
  if (rows.length !== 1 || row.version !== command.version || !row.healthy ||
      (command.action === "SEAL" && row.enabled)) {
    fail(409, "Agent 注册实例不唯一、版本变化、异常或尚未下线，请刷新核对");
  }
  verifyStatus(row.status, command, after);
  return row;
}

function createAgentRollout(requestAgent) {
  const pending = new Set();

  async function run(environment, namespace, actor, authorize, command) {
    async function gateway(action) {
      authorize();
      const response = await requestAgent(environment, namespace, action ? "instances/action" : "instances",
        action ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) } : {});
      const result = await response.json().catch(() => null);
      authorize();
      if (response.status === 409 || result?.code === 409) fail(409, "Agent 状态冲突，请刷新后重新核对");
      if (!response.ok || result?.code !== 200 || typeof result.msg !== "string" || !result.data) {
        fail(502, `Agent 接口请求失败或响应无效（HTTP ${response.status}），请核对 MQ Gateway 路由和服务版本`);
      }
      return result.data;
    }

    async function list() {
      const data = await gateway();
      if (data.namespace !== namespace || !label(data.group) || data.group === "DUBBO_GROUP" || !Array.isArray(data.instances)) {
        fail(502, "Agent Gateway 返回的环境、分组或实例列表不匹配");
      }
      if (command && data.group !== command.group) fail(409, "Agent 分组已变化，请刷新后重新核对");
      return { namespace, group: data.group, instances: data.instances.map(instanceView) };
    }

    if (!command) return list();
    if (Object.keys(command).length !== commandFields.length || !commandFields.every((k) => label(command[k])) ||
        command.namespace !== namespace || command.group === "DUBBO_GROUP" || command.service !== service ||
        !uuid.test(command.processId) || !["SEAL", "RESUME"].includes(command.action)) {
      fail(400, "请指定单个 Agent 的注册标识、版本、进程和操作");
    }
    const key = JSON.stringify([environment.id, namespace, command.instanceId]);
    if (pending.has(key)) fail(409, "此实例正在操作中，请稍后重新核对");
    pending.add(key);
    const audit = { event: "agent-rollout", actor, environmentId: environment.id, ...command };
    try {
      const before = verifyTarget(await list(), command, false);
      console.info(JSON.stringify({ ...audit, phase: "dispatch" }));
      const status = await gateway(command);
      verifyStatus(statusView(status), command, true);
      const after = verifyTarget(await list(), command, true);
      if (before.ip !== after.ip || before.port !== after.port || before.cluster !== after.cluster) {
        fail(409, "Agent 注册地址已变化，请重新核对");
      }
      console.info(JSON.stringify({ ...audit, phase: "confirmed" }));
      return after;
    } catch (error) {
      console.info(JSON.stringify({ ...audit, phase: "unconfirmed", status: error.status || 502 }));
      throw error;
    } finally {
      pending.delete(key);
    }
  }

  return { run };
}

module.exports = { createAgentRollout };
