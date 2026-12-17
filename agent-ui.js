const agentRollout = (() => {
  'use strict';

  const service = 'yueyi-agent';
  const notice = document.getElementById('agent-notice');
  const cancel = document.getElementById('agent-cancel');
  const dialog = document.getElementById('agent-confirm');
  let confirming = false;
  let scope;
  let operation;

  function configured() {
    return state.connected && environments.get(activeEnvironmentId)?.agentNamespaces?.includes(state.instancesNamespace);
  }

  function writable() {
    return canWriteEnvironment() && environments.get(activeEnvironmentId).agentWriteNamespaces?.includes(state.instancesNamespace);
  }

  function reset() {
    if (dialog?.open) dialog.close('cancel');
    scope?.controller.abort();
    scope = undefined;
    if (operation) state.loading = false;
    operation = undefined;
    cancel.hidden = true;
    notice.textContent = '';
  }

  function current(ctx) {
    return ctx && ctx === scope && configured() && ctx.accountId === account?.id &&
      ctx.environment === activeEnvironmentId && ctx.revision === state.connectionRevision &&
      ctx.namespace === state.instancesNamespace && ctx.namespace === (state.namespaceId || 'public') &&
      ctx.upstream === state.instancesNacosUpstream;
  }

  function guard(ctx) {
    if (!current(ctx)) throw new Error('环境、账号或命名空间已变更');
    ctx.controller.signal.throwIfAborted();
    if (operation && !writable()) throw new Error('当前环境无写入权限');
    if (operation?.deadline && Date.now() >= operation.deadline) throw new Error('等待排空超时');
  }

  function requestSignal(ctx, timeout = 15000) {
    guard(ctx);
    const ms = operation?.deadline ? Math.min(timeout, Math.max(1, operation.deadline - Date.now())) : timeout;
    return AbortSignal.any([ctx.controller.signal, AbortSignal.timeout(ms)]);
  }

  async function gateway(ctx, body) {
    const path = '/agent-api/' + encodeURIComponent(ctx.namespace) + '/instances';
    const response = await fetch(body ? path + '/action' : path, {
      method: body ? 'POST' : 'GET',
      headers: dashboardHeaders({
        'X-Dashboard-Environment': ctx.environment,
        ...(operation && !body ? { 'X-Dashboard-Require-Write': '1' } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      }),
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: requestSignal(ctx, body ? 50000 : 15000)
    });
    guard(ctx);
    await checkSession(response);
    if (response.status === 409) throw new Error('实例状态冲突，请刷新后重新核对');
    const result = await response.json();
    guard(ctx);
    if (!response.ok) {
      throw new Error(result?.message || 'Agent 请求失败（' + response.status + '）');
    }
    if (!body && (result?.namespace !== ctx.namespace || !nonempty(result?.group) || !Array.isArray(result?.instances))) {
      throw new Error('Gateway 返回的命名空间或实例列表无效');
    }
    return result;
  }

  async function refresh() {
    if (!configured() || !state.instances.some(row => row.serviceName === service && row.groupName !== 'DUBBO_GROUP')) return;
    const ctx = scope = {
      accountId: account.id, environment: activeEnvironmentId, revision: state.connectionRevision,
      namespace: state.instancesNamespace, upstream: state.instancesNacosUpstream, controller: new AbortController()
    };
    try {
      if (!ctx.upstream) throw new Error('无法核对 Nacos 地址');
      ctx.snapshot = await gateway(ctx);
    } catch (error) {
      if (!current(ctx)) return;
      ctx.error = error.message;
      notice.textContent = 'Agent 状态读取失败，' + ctx.error;
    }
    if (current(ctx)) renderTable();
  }

  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  const counters = s => `整轮 accepted ${s.accepted} · queued ${s.queued} · active ${s.active}`;
  const drained = (instance, row) => !instance.enabled && !row.enabled && row.status.registryStatus === 'DOWN' &&
    row.status.accepted === 0 && row.status.queued === 0 && row.status.active === 0;

  function registrationMatches(instance, gatewayId) {
    if (instance.instanceId == null || instance.instanceId === gatewayId) return true;
    if (instance.clusterName !== 'DEFAULT') return false;
    // Nacos catalog/instances may omit DEFAULT inside the ID. Rebuild both complete
    // spellings from the selected row; the command still uses the exact Gateway ID.
    const prefix = `${instance.ip}#${instance.port}#`;
    const suffix = `#${instance.groupName}@@${service}`;
    const compact = prefix + suffix;
    const full = prefix + 'DEFAULT' + suffix;
    return (instance.instanceId === compact && gatewayId === full) ||
      (instance.instanceId === full && gatewayId === compact);
  }

  function validate(instance, row, pinned) {
    if (!row || row.service !== service || row.ip !== instance.ip || row.port !== instance.port ||
        row.cluster !== instance.clusterName || !nonempty(row.instanceId) ||
        !registrationMatches(instance, row.instanceId)) {
      throw new Error('无法唯一核对 Agent 注册实例');
    }
    if (row.error) throw new Error(String(row.error));
    const s = row.status;
    if (!s || !nonempty(s.instanceId) || !['UP', 'DOWN'].includes(s.registryStatus) ||
        typeof row.enabled !== 'boolean' || typeof s.sealed !== 'boolean' ||
        ![s.accepted, s.queued, s.active].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Agent 状态未知或版本不兼容');
    }
    if (!nonempty(row.version) || row.version !== instance.metadata.version || s.routeVersion !== row.version) {
      throw new Error('Agent 版本缺失或不一致');
    }
    if (pinned && (row.instanceId !== pinned.instanceId || row.version !== pinned.version || s.instanceId !== pinned.processId)) {
      throw new Error('Agent 注册实例、版本或进程已变更');
    }
    if (!instance.registrationKnown || !instance.healthy || row.healthy !== true || s.ready !== true) {
      throw new Error('注册状态未知、实例异常或进程未就绪');
    }
    return row;
  }

  function match(instance, snapshot, pinned) {
    if (snapshot.group !== instance.groupName || (pinned && snapshot.group !== pinned.group)) {
      throw new Error('Agent 分组不一致');
    }
    const rows = snapshot.instances.filter(row => row?.service === service && row.ip === instance.ip &&
      row.port === instance.port && row.cluster === instance.clusterName);
    if (rows.length !== 1 || snapshot.instances.filter(row => row?.instanceId === rows[0].instanceId).length !== 1) {
      throw new Error('未匹配到唯一的 Agent HTTP 实例');
    }
    return validate(instance, rows[0], pinned);
  }

  function view(instance, busy) {
    if (instance.serviceName !== service || instance.groupName === 'DUBBO_GROUP' || !current(scope)) return {};
    const snapshot = scope.snapshot;
    if (snapshot && snapshot.group !== instance.groupName) return {};
    try {
      if (!snapshot) throw new Error(scope.error || '正在核对状态…');
      if (state.instances.filter(row => row.key === instance.key).length !== 1) throw new Error('Nacos 实例不唯一');
      const row = match(instance, snapshot);
      const s = row.status;
      const sealed = s.sealed && drained(instance, row);
      const accepting = !s.sealed && instance.enabled && row.enabled && s.registryStatus === 'UP';
      const pending = operation?.key === instance.key;
      const label = pending ? operation.label + '中，待核对' : instance.enabled !== row.enabled ? '上下线状态不一致' : sealed ? '已停止接单' :
        s.sealed ? '封口状态待核对' : accepting ? '接单中' : '未封口';
      const info = `<div data-agent-status title="进程 ${escapeHtml(s.instanceId)}">
        <span class="status ${!pending && (sealed || accepting) ? 'good' : 'warn'}">${label}</span> 注册 ${s.registryStatus}
        <div>${counters(s)}</div></div>`;
      const action = !writable() ? '' : `<button type="button" class="${s.sealed ? 'success' : 'danger'}"
        data-action="agent-${s.sealed ? 'resume' : 'drain'}" data-key="${escapeHtml(instance.key)}"
        ${busy || instance.enabled !== row.enabled ? 'disabled' : ''}>${s.sealed ? '恢复接单' : '排空并停止接单'}</button>`;
      return { info, action };
    } catch (error) {
      return { info: `<div data-agent-status>Agent · ${escapeHtml(error.message)}</div>` };
    }
  }

  function nacosScope(ctx) {
    return { namespace: ctx.namespace, upstream: ctx.upstream, signal: requestSignal(ctx) };
  }

  async function readNacos(ctx, instance) {
    const instances = await loadInstancesForService(serviceKey(instance), nacosScope(ctx));
    guard(ctx);
    const matches = instances.filter(item => item.serviceName === service && item.groupName === instance.groupName &&
      item.ip === instance.ip && item.port === instance.port && item.clusterName === instance.clusterName);
    if (matches.length !== 1) throw new Error('Nacos 中已找不到唯一的目标实例');
    Object.assign(instance, matches[0]);
  }

  async function readPair(ctx, instance, pinned) {
    await readNacos(ctx, instance);
    const snapshot = await gateway(ctx);
    const row = match(instance, snapshot, pinned);
    ctx.snapshot = snapshot;
    return row;
  }

  async function drain(ctx, instance, pinned, progress) {
    if (instance.enabled) {
      progress('正在请求单台下线');
      const response = await updateInstanceEnabled(instance, false, nacosScope(ctx));
      guard(ctx);
      if (!(response === true || response === 'ok' || response?.code === 0 && response.data !== false)) {
        throw new Error('Nacos 未确认下线请求');
      }
    }
    let offline = !instance.enabled;
    for (;;) {
      const row = await readPair(ctx, instance, pinned);
      if (row.status.sealed) throw new Error('进程封口状态已变更');
      if (offline && (instance.enabled || row.enabled)) throw new Error('实例已重新上线');
      offline = !instance.enabled && !row.enabled;
      const down = offline && row.status.registryStatus === 'DOWN';
      progress(`${down ? '等待排空' : '等待注册下线'} · ${counters(row.status)}`);
      if (drained(instance, row)) return;
      await new Promise(resolve => {
        const signal = ctx.controller.signal;
        const timer = setTimeout(finish, 3000);
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        }
        signal.addEventListener('abort', finish, { once: true });
      });
    }
  }

  function confirmAction(ctx, label, target, detail, seal) {
    if (!dialog) throw new Error('缺少 Agent 确认框，请重新加载看板页面');
    document.getElementById('agent-confirm-title').textContent = '确认' + label + '？';
    document.getElementById('agent-confirm-scope').textContent = environments.get(ctx.environment).name + ' · ' + ctx.namespace;
    document.getElementById('agent-confirm-target').textContent = target;
    document.getElementById('agent-confirm-detail').textContent = detail;
    const apply = document.getElementById('agent-confirm-action');
    apply.textContent = '确认' + label;
    apply.className = seal ? 'danger' : 'success';
    // Esc closes a dialog without changing its previous return value.
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'apply'), { once: true });
    });
  }

  async function run(action, key) {
    const ctx = scope;
    if (confirming || operation || !current(ctx) || !ctx.snapshot || !writable() ||
        state.loading || mq.isOperating() || switchingEnvironment) return;
    const targets = state.instances.filter(item => item.serviceName === service && item.key === key);
    if (targets.length !== 1 || !['agent-drain', 'agent-resume'].includes(action)) return;
    const instance = targets[0];
    const seal = action === 'agent-drain';
    const label = seal ? '排空并停止接单' : '恢复接单';
    let item;
    try {
      const row = match(instance, ctx.snapshot);
      if (row.status.sealed === seal || row.enabled !== instance.enabled) throw new Error('实例状态不一致');
      const pinned = {
        namespace: ctx.namespace, group: instance.groupName, service, instanceId: row.instanceId,
        version: row.version, processId: row.status.instanceId, action: seal ? 'SEAL' : 'RESUME'
      };
      const target = `${service} · ${instance.ip}:${instance.port} · ${instance.groupName} / ${instance.clusterName} · ${row.version} · 进程 ${pinned.processId}`;
      const detail = seal ? '将对单台实例下线并等待排空，最多等待 10 分钟。中止后不会自动上线。' : '仅恢复进程接单，不会自动上线。';
      confirming = true;
      try {
        if (!await confirmAction(ctx, label, target, detail, seal)) return;
      } finally {
        confirming = false;
      }
      if (!current(ctx)) return;
      const selected = state.instances.filter(item => item.key === key);
      if (!writable() || state.loading || mq.isOperating() || switchingEnvironment ||
          selected.length !== 1 || selected[0] !== instance) {
        throw new Error('确认期间权限、操作状态或目标实例已变化');
      }
      match(instance, ctx.snapshot, pinned);
      item = beginOperation(label, 'agent', seal, [{ key, label: target }], instance.groupName).items[0];
      operation = { key, label, deadline: seal ? Date.now() + 600000 : null };
      state.loading = true;
      cancel.hidden = !seal;
      startOperationItem(item);
      render();
      const progress = text => {
        guard(ctx);
        item.detail = text;
        notice.textContent = `${instance.ip}:${instance.port} · ${text}`;
        updateOperationHistory();
        renderSummary();
        renderTable();
      };
      progress('正在重新核对 Agent 实例与进程');
      const fresh = await readPair(ctx, instance, pinned);
      if (fresh.status.sealed === seal || fresh.enabled !== instance.enabled || fresh.enabled !== row.enabled) {
        throw new Error('实例接单或上线状态已变化');
      }
      if (seal) await drain(ctx, instance, pinned, progress);
      cancel.hidden = true;
      progress('正在提交并回读确认');
      // Drain deadline has passed its last check. Give the command and readback their own timeouts.
      operation.deadline = null;
      const confirmed = await gateway(ctx, pinned);
      validate(instance, confirmed, pinned);
      if (confirmed.status.sealed !== seal || (seal && !drained(instance, confirmed))) {
        throw new Error('Gateway 未确认预期状态');
      }
      // Nacos alone cannot detect a new process registered at the same address.
      const latest = await readPair(ctx, instance, pinned);
      if (latest.status.sealed !== seal || (seal && !drained(instance, latest))) {
        throw new Error('回读未确认预期状态');
      }
      item.status = 'success';
      item.detail = seal ? '已停止接单，已确认下线且三项计数为零' : '已恢复接单，未操作 Nacos 上线';
      notice.textContent = `${instance.ip}:${instance.port} · ${item.detail}`;
    } catch (error) {
      if (!current(ctx)) {
        if (item) {
          item.status = 'unknown';
          item.detail = '操作范围发生变化，请重新核对实例';
        }
        return;
      }
      ctx.snapshot = undefined;
      ctx.error = '状态待核对，请刷新实例';
      const reason = error.name === 'TimeoutError' ? '请求超时' : error.name === 'AbortError' ? '已中止等待' : error.message;
      notice.textContent = `${label}中止 · ${reason}。请刷新并核对下线与接单状态`;
      if (item) {
        item.status = 'unknown';
        item.detail = notice.textContent;
      }
    } finally {
      if (ctx === scope && item) {
        operation = undefined;
        state.loading = false;
        cancel.hidden = true;
        updateOperationHistory();
        render();
      }
    }
  }

  cancel.addEventListener('click', () => {
    if (operation && !cancel.hidden) scope.controller.abort();
  });

  return { refresh, reset, view, run, isOperating: () => Boolean(operation) };
})();
