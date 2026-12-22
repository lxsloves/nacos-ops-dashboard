const mq = (() => {
  'use strict';

  const byId = (id) => document.getElementById(id);
  const stateLabels = new Map([
    ['RUNNING', ['消费中', 'good']],
    ['STARTING', ['启动中', 'warn']],
    ['DRAINING', ['排空中', 'warn']],
    ['DISABLED', ['未启用', 'neutral']],
    ['PAUSED', ['已暂停', 'neutral']],
    ['PARTIAL', ['部分运行', 'warn']],
    ['UNAVAILABLE', ['不可用', 'bad']]
  ]);
  const dialog = byId('confirm');
  const message = byId('mq-notice');
  let snapshot;
  let stale = true;
  let loading = false;
  let operating = false;
  let poll;
  let confirmation;
  let instances = new Map();

  async function request(url, body) {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: dashboardHeaders({
        'X-Dashboard-Environment': activeEnvironmentId,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      }),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    await checkSession(response);
    const payload = await response.json().catch(() => null);
    if (!response.ok || Number(payload?.code) !== 200) {
      const status = response.ok ? Number(payload?.code) : response.status;
      const error = new Error(payload?.msg || (status ? `请求失败（${status}）` : '响应格式不正确'));
      error.reason = payload?.reason;
      throw error;
    }
    return payload.data;
  }

  function reset() {
    transfer.reset();
    snapshot = undefined;
    instances.clear();
    stale = true;
    loading = false;
    operating = false;
    clearTimeout(poll);
    confirmation = undefined;
    if (dialog.open) dialog.close();
    message.textContent = '';
  }

  function rowState(row) {
    if (row.service === 'yueyi-system' && row.status?.storyboardTransfer?.enabled === false) return 'DISABLED';
    return row.error || !stateLabels.has(row.status?.state)
      ? 'UNAVAILABLE' : row.status.state;
  }

  function allowedActions(row) {
    if (snapshot?.readOnly || !row?.instanceId) return [];
    switch (rowState(row)) {
      case 'RUNNING': return ['PAUSE'];
      case 'PAUSED': return ['RESUME'];
      case 'PARTIAL': return ['PAUSE', 'RESUME'];
      default: return [];
    }
  }

  function displayAddress(row) {
    return `${row.ip?.includes(':') ? `[${row.ip}]` : (row.ip || '—')}:${row.port ?? '—'}`;
  }

  function displayTarget(row) {
    return `${row.service} · ${displayAddress(row)} · 版本 ${row.version ?? '未登记'} · ID ${row.instanceId}`;
  }

  function instanceKey(group, service, ip, port, cluster) {
    return JSON.stringify([group, service, ip, Number(port), cluster || 'DEFAULT']);
  }

  function scopeMatches() {
    const namespace = state.namespaceId || 'public';
    return Boolean(state.connected && snapshot && state.instancesNamespace === namespace &&
      snapshot.upstream === state.instancesNacosUpstream && (snapshot.namespace || 'public') === namespace);
  }

  function gatewayRoute(namespace) {
    return `/mq-api/${encodeURIComponent(namespace)}`;
  }

  function match(instance) {
    if (stale || !scopeMatches()) return undefined;
    return instances.get(instanceKey(instance.groupName, instance.serviceName, instance.ip, instance.port, instance.clusterName));
  }

  function renderInfo(row, item) {
    const system = item.serviceName === 'yueyi-system' && item.groupName === 'DEFAULT_GROUP';
    if (!row) return system ? '<small>转存状态不可用</small>' : '—';
    const [label, style] = stateLabels.get(rowState(row));
    const detail = row.error || row.status?.error;
    return `<span class="status ${style}">${label}</span>
      ${row.version ? `<small>版本 ${escapeHtml(row.version)}</small>` : ''}
      ${system ? transfer.rowInfo(row) : row.status?.activeCount != null ? `<small>处理中 ${escapeHtml(row.status.activeCount)}</small>` : ''}
      ${detail ? `<small>${escapeHtml(detail)}</small>` : ''}`;
  }

  function isLocked() {
    return !canWriteEnvironment() || switchingEnvironment || state.loading || loading || stale || operating || dialog.open || transfer.busy() || !scopeMatches();
  }

  function canAct(action, targets) {
    return !isLocked() && targets.length > 0 && targets.every((row) => allowedActions(row).includes(action));
  }

  function renderActions(row, instanceKey) {
    if (!row) return '';
    return allowedActions(row).map((action) => `<button type="button" class="${action === 'PAUSE' ? 'danger' : 'success'}"
      data-action="mq-${action}" data-key="${escapeHtml(instanceKey)}" ${isLocked() ? 'disabled' : ''}>${actionLabel(action)}</button>`).join('');
  }

  function filters() {
    return {
      states: [...stateLabels],
      versions: scopeMatches() && !stale
        ? [...new Set([...instances.values()].map((row) => row?.version).filter(Boolean))].sort()
        : []
    };
  }

  function statusText() {
    if (stale || !scopeMatches()) return '';
    return `MQ 命名空间：${snapshot.namespace || 'public'} · 分组：${snapshot.group}${snapshot.readOnly ? ' · 只读' : ''}`;
  }

  function applyOperationStatus(entry, item, status) {
    if (status?.error || status?.state === 'UNAVAILABLE') {
      item.status = 'failure';
      item.detail = String(status.error || '消费实例不可用').slice(0, 180);
    } else if (status?.state === entry.desired) {
      item.status = 'success';
      item.detail = `已确认${stateLabels.get(status.state)[0]}`;
    } else {
      item.status = 'checking';
      item.detail = stateLabels.get(status?.state)?.[0] || '请求已受理，等待状态确认';
    }
  }

  function confirmMqOperations() {
    const observed = new Map(snapshot.instances.map((row) => [row.instanceId, row.status]));
    let changed = false;
    for (const entry of awaitingOperations('mq', snapshot.namespace)) {
      if (entry.group !== snapshot.group) continue;
      for (const item of entry.items) {
        if (item.status !== 'checking' || !observed.has(item.key)) continue;
        const status = observed.get(item.key);
        if (status?.state !== entry.desired && status?.state !== 'UNAVAILABLE' && !status?.error) continue;
        applyOperationStatus(entry, item, status);
        changed = true;
      }
    }
    if (changed) updateOperationHistory();
  }

  function schedulePoll() {
    clearTimeout(poll);
    if (stale || operating || dialog.open || transfer.busy() || !scopeMatches()) return;
    const recentPending = awaitingOperations('mq', snapshot.namespace)
      .some((entry) => entry.group === snapshot.group && Date.now() - entry.time < 60000);
    if (transfer.polling() || recentPending || snapshot.instances.some((row) => ['STARTING', 'DRAINING'].includes(row.status?.state))) {
      poll = setTimeout(() => refresh(true), 3000);
    }
  }

  async function refresh(automatic = false) {
    if (!state.connected || loading || operating || dialog.open || transfer.busy()) return;
    clearTimeout(poll);
    const connectionRevision = state.connectionRevision;
    const { instancesNamespace: namespace, instancesNacosUpstream: upstream } = state;
    loading = true;
    if (!automatic) message.textContent = '正在读取 MQ 状态…';
    renderTable();
    try {
      if (!upstream) throw new Error('未取得当前实例使用的 Nacos 代理地址');
      const data = await request(`${gatewayRoute(namespace)}/instances`);
      if (connectionRevision !== state.connectionRevision) return;
      if ((data.namespace || 'public') !== namespace) {
        throw new Error(`Gateway 返回的命名空间为 ${data.namespace || 'public'}，当前选择为 ${namespace}`);
      }
      snapshot = { ...data, namespace, upstream };
      instances = new Map();
      for (const row of snapshot.instances) {
        const key = instanceKey(snapshot.group, row.service, row.ip, row.port, row.cluster);
        instances.set(key, instances.has(key) ? undefined : row);
      }
      stale = false;
      confirmMqOperations();
      transfer.refresh(snapshot, automatic);
      const errors = snapshot.errors ?? [];
      message.textContent = errors.map(({ service, message }) => `${service} · ${message}`).join('；');
    } catch (error) {
      if (connectionRevision !== state.connectionRevision) return;
      stale = true;
      transfer.unavailable();
      message.textContent = error.reason === 'MQ_ROUTE_MISSING'
        ? error.message : `MQ 读取失败：${error.message}`;
    } finally {
      if (connectionRevision === state.connectionRevision) {
        loading = false;
        renderFilters();
        renderTable();
        schedulePoll();
      }
    }
  }

  function actionLabel(action) {
    return action === 'PAUSE' ? '暂停消费' : '恢复消费';
  }

  function confirmAction(action, targets) {
    if (!canAct(action, targets)) return;
    clearTimeout(poll);
    confirmation = { action, targets };
    byId('confirm-title').textContent = `确认${actionLabel(action)}`;
    byId('confirm-scope').textContent = `命名空间 ${snapshot.namespace || '—'} · 分组 ${snapshot.group || '—'} · ${targets.length} 个实例`;
    byId('confirm-targets').replaceChildren(...targets.map((row) => {
      const item = document.createElement('li');
      item.textContent = displayTarget(row);
      return item;
    }));
    const button = byId('confirm-action');
    button.className = action === 'PAUSE' ? 'pause' : 'resume';
    button.textContent = actionLabel(action);
    dialog.returnValue = '';
    dialog.showModal();
  }

  async function runAction(action, targets) {
    const { namespace, group } = snapshot;
    const route = gatewayRoute(namespace || 'public');
    const connectionRevision = state.connectionRevision;
    operating = true;
    render();
    const entry = beginOperation(actionLabel(action), 'mq', action === 'PAUSE' ? 'PAUSED' : 'RUNNING',
      targets.map((row) => ({ key: row.instanceId, label: displayTarget(row) })), group);
    for (const [index, row] of targets.entries()) {
      const item = entry.items[index];
      startOperationItem(item);
      try {
        const { service, instanceId, version } = row;
        const status = await request(`${route}/instances/action`,
          { namespace, group, service, instanceId, version: version ?? null, action });
        if (connectionRevision !== state.connectionRevision) return;
        applyOperationStatus(entry, item, status);
      } catch (error) {
        if (connectionRevision !== state.connectionRevision) return;
        item.status = 'failure';
        item.detail = error.message.slice(0, 180);
      }
      updateOperationHistory();
    }
    operating = false;
    render();
    await refresh();
  }

  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'apply' && confirmation && canAct(confirmation.action, confirmation.targets)) {
      const { action, targets } = confirmation;
      confirmation = undefined;
      runAction(action, targets);
    } else {
      confirmation = undefined;
      schedulePoll();
    }
  });
  function eligibleTargets(action, targets) {
    return [...new Set(targets.filter((row) => allowedActions(row).includes(action)))];
  }

  return { schedulePoll, isLoading: () => loading, isOperating: () => operating || transfer.busy(), eligibleTargets, match, rowState, renderInfo, renderActions, filters, statusText, refresh, reset, canAct, confirmAction };
})();
