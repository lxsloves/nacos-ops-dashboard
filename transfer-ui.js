const transfer = (() => {
  'use strict';
  const el = name => document.getElementById('transfer-' + name);
  const panel = el('panel'), dialog = el('dialog'), edit = el('edit'), input = el('input');
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const count = n => valid(n) ? n : '未知';
  const details = row => row?.status?.storyboardTransfer;
  const enabled = row => details(row)?.enabled === true && row.status.state !== 'DISABLED' &&
    !row.status.error && !row.error;
  let scope;
  let confirmation;
  let submitting = false;
  let follow;

  function rowInfo(row) {
    const info = details(row);
    if (row.status?.state === 'DISABLED' || info?.enabled === false) return '';
    const active = count(row.status?.activeCount);
    if (!enabled(row)) return '<small>转存并发未知（旧版或未上报）</small><small>处理中 ' + active + '</small>';
    const target = info.configuredConcurrency > 0 ? count(info.configuredConcurrency) : '未知';
    return `<small>容器目标 ${target} · 实际消费者 ${count(info.consumerCount)}</small>
      <small>处理中 ${active}</small>`;
  }

  function current(ctx) {
    return ctx && ctx === scope && ctx.account === account?.id && ctx.id === activeEnvironmentId &&
      ctx.namespace === state.instancesNamespace && ctx.namespace === (state.namespaceId || 'public') &&
      state.connected && state.connectionRevision === ctx.revision;
  }

  function reset() {
    scope?.controller.abort();
    scope = follow = confirmation = undefined;
    submitting = false;
    if (dialog.open) dialog.close();
    panel.hidden = edit.hidden = true;
    el('result').textContent = '';
  }

  function unavailable() {
    if (!current(scope)) return reset();
    scope.controller.abort();
    scope.config = undefined;
    scope.pending = false;
    edit.hidden = true;
    el('config').textContent = 'MQ 状态读取失败，请刷新核对';
    el('queues').replaceChildren();
  }

  function canEdit(ctx) {
    return current(ctx) && account.role === 'admin' && canWriteEnvironment() && !ctx.readOnly &&
      ctx.config?.revision && !ctx.config.reason && ctx.rows.some(enabled);
  }

  function updateButton(busy) {
    edit.hidden = !canEdit(scope);
    edit.disabled = busy || submitting || mq.isLoading();
  }

  function drawQueues(ctx, queues) {
    const list = el('queues');
    list.replaceChildren();
    const names = new Set(ctx.rows.filter(enabled).map(r => details(r).queueName).filter(Boolean));
    for (const q of queues) {
      if (names.size && !names.has(q.queueName)) continue;
      const line = document.createElement('div');
      const name = document.createElement('span');
      name.textContent = q.queueName;
      line.append(name);
      for (const [label, value] of [['主队列 Ready', q.ready], ['未确认', q.unacknowledged], ['重试', q.retry], ['死信', q.dead]]) {
        const metric = document.createElement('span');
        const number = document.createElement('strong');
        number.textContent = count(value);
        metric.append(label + ' ', number);
        line.append(metric);
      }
      list.append(line);
    }
    for (const name of names) {
      if (queues.some(q => q.queueName === name)) continue;
      const missing = document.createElement('div');
      missing.textContent = name + ' · 未配置该队列的积压数据源';
      list.append(missing);
    }
    if (!list.childElementCount) list.textContent = '队列积压不可用，未配置数据源或未取得队列名';
  }

  function showConfig(ctx) {
    const { config, rows } = ctx;
    const parts = [];
    if (config.nodes) {
      parts.push(`普通配置每实例 ${config.target}${config.defaulted ? '（默认）' : ''}`);
      if (config.gray) parts.push(`IP 灰度每实例 ${config.gray.target}（${config.gray.ips.join('、')}）`);
      let running = 0, applied = 0, paused = 0, disabled = 0;
      for (const node of config.nodes) {
        const matches = rows.filter(row => row.ip === node.ip && row.port === node.port && row.cluster === node.cluster &&
          (row.version ?? null) === node.version);
        const expected = config.gray?.ips.includes(node.ip) ? config.gray.target : config.target;
        if (matches.length !== 1) continue;
        const row = matches[0];
        if (row.error || row.status?.error) continue;
        if (row.status?.state === 'DISABLED' || details(row)?.enabled === false) disabled++;
        else if (row.status?.state === 'PAUSED') paused++;
        else if (enabled(row) && row.status.state === 'RUNNING') {
          running++;
          if (details(row).configuredConcurrency === expected && details(row).consumerCount === expected) applied++;
        }
      }
      const other = config.nodes.length - running - paused - disabled;
      parts.push(running ? `消费中实际达到目标 ${applied} / ${running}` : '暂无可核对的消费中节点');
      if (paused) parts.push(`暂停 ${paused}`);
      if (disabled) parts.push(`未启用 ${disabled}`);
      if (other) parts.push(`待确认 ${other}`);
      if (follow && config.target !== follow.target) {
        el('result').textContent = '共享配置已再次变化，请按最新目标核对。';
        follow = undefined;
      } else if (follow && applied === running) {
        follow = undefined;
      }
    }
    if (config.reason) parts.push(config.reason);
    else if (!rows.some(enabled)) parts.push('暂无已确认启用转存的节点');
    el('config').textContent = parts.join(' · ');
  }

  async function request(ctx, body) {
    const response = await fetch('/transfer-api/' + encodeURIComponent(ctx.namespace), {
      method: body ? 'POST' : 'GET',
      headers: dashboardHeaders({ 'X-Dashboard-Environment': ctx.id, ...(body ? { 'Content-Type': 'application/json' } : {}) }),
      body: body ? JSON.stringify(body) : undefined, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([ctx.controller.signal, AbortSignal.timeout(body ? 55000 : 20000)])
    });
    if (!current(ctx)) throw new Error('环境已切换');
    await checkSession(response);
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || '请求失败');
    if (data.namespace !== ctx.namespace || data.group !== 'DEFAULT_GROUP') throw new Error('转存配置范围不一致');
    return data;
  }

  async function refresh(snapshot, automatic) {
    const { namespace, group, readOnly } = snapshot;
    if (group !== 'DEFAULT_GROUP' || !state.instances.some(i => i.groupName === group && i.serviceName === 'yueyi-system')) {
      reset();
      return;
    }
    if (scope && !current(scope)) reset();
    const rows = snapshot.instances.filter(row => row.service === 'yueyi-system');
    if (automatic && scope?.pending) {
      scope.rows = rows;
      scope.readOnly = readOnly;
      return;
    }
    scope?.controller.abort();
    const ctx = scope = {
      account: account.id, id: activeEnvironmentId, namespace, readOnly, revision: state.connectionRevision,
      rows, pending: true, controller: new AbortController()
    };
    panel.hidden = false;
    edit.hidden = true;
    el('config').textContent = '正在核对共享配置和队列…';
    el('queues').replaceChildren();
    try {
      const { config, queues } = await request(ctx);
      if (!current(ctx)) return;
      ctx.config = config;
      showConfig(ctx);
      drawQueues(ctx, queues);
      updateButton(state.loading || switchingEnvironment || mq.isOperating());
    } catch (error) {
      if (current(ctx)) el('config').textContent = '转存配置和队列不可用 · ' + error.message;
    } finally {
      ctx.pending = false;
      if (current(ctx) && follow) {
        if (ctx.config?.nodes) mq.schedulePoll();
        else follow = undefined;
      }
    }
  }

  edit.addEventListener('click', () => {
    const ctx = scope;
    if (!canEdit(ctx) || edit.disabled || dialog.open) return;
    confirmation = ctx;
    const { config } = ctx;
    el('scope').textContent = `${environments.get(ctx.id).name} · ${ctx.namespace} / DEFAULT_GROUP · 每实例当前 ${config.target}`;
    el('nodes').replaceChildren(...config.nodes.map(node => {
      const li = document.createElement('li');
      li.textContent = `${node.ip}:${node.port} · ${node.cluster} · 版本 ${node.version ?? '未知'}`;
      return li;
    }));
    input.value = config.target;
    input.setCustomValidity('');
    dialog.showModal();
  });
  input.addEventListener('input', () => input.setCustomValidity(''));
  el('cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (!dialog.open) confirmation = undefined;
    mq.schedulePoll();
  });
  el('form').addEventListener('submit', async event => {
    event.preventDefault();
    const ctx = confirmation;
    if (!dialog.open || mq.isLoading() || !canEdit(ctx) || submitting || switchingEnvironment || state.loading) return;
    const concurrency = Number(input.value);
    if (!/^\d+$/.test(input.value) || concurrency < 1 || concurrency > 2147483647) {
      input.setCustomValidity('请输入 1 到 2147483647 的正整数');
      input.reportValidity();
      return;
    }
    submitting = true;
    dialog.close();
    render();
    el('result').textContent = '正在核对节点并更新共享配置…';
    try {
      const result = await request(ctx, { concurrency, revision: ctx.config.revision });
      if (!current(ctx)) return;
      if (result.config?.target !== concurrency) throw new Error('回读目标不一致');
      follow = { target: concurrency, until: Date.now() + 60000 };
      el('result').textContent = `已配置每实例 ${concurrency}，实际并发以节点上报为准。暂停节点需恢复消费后核对。`;
    } catch (error) {
      if (!current(ctx)) return;
      follow = undefined;
      el('result').textContent = '未确认调整 · ' + error.message + '。请核对回读结果后再操作。';
    } finally {
      if (current(ctx)) {
        submitting = false;
        ctx.config = undefined;
        render();
        await mq.refresh();
      }
    }
  });
  return { rowInfo, refresh, reset, unavailable, updateButton, busy: () => submitting || dialog.open,
    polling: () => follow && !scope?.pending && Date.now() < follow.until };
})();
