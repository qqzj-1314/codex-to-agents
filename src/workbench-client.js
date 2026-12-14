const wb$ = id => document.getElementById(id);
const wbState = {
  orders: [], selected: null, detail: null, events: [], nextCursor: null, eventCursor: null,
  listBusy: false, detailBusy: false, actionBusy: false, sourceTouched: false,
  executorTouched: false, singleModel: '', singleEffort: '', cancelRequested: false, timer: null, operations: {},
};
const WB_ACTIVE = new Set(['queued', 'dispatching', 'executing', 'cancelling', 'starting', 'delivering', 'finishing']);
const wbError = (id, error) => { wb$(id).textContent = error?.message ?? String(error);wb$(id).className = 'wb-message error'; };
const wbNote = (id, text) => { wb$(id).textContent = text;wb$(id).className = 'wb-message'; };
const wbOption = (value, text, disabled = false) => {
  const option = document.createElement('option');option.value = value;option.textContent = text;option.disabled = disabled;return option;
};
const wbModelRoute = model => JSON.stringify([model.provider, model.model]);
function wbOperationId(kind, payload) {
  const fingerprint = JSON.stringify(payload);
  if (!wbState.operations[kind] || wbState.operations[kind].fingerprint !== fingerprint) {
    if (!window.crypto?.randomUUID) throw new Error('当前宿主无法生成操作 UUID，未提交操作。');
    wbState.operations[kind] = { id: window.crypto.randomUUID(), fingerprint };
  }
  return wbState.operations[kind].id;
}

function renderWorkbenchModels(data) {
  if (!window.agentsDevelopment || !data?.worker?.executors) return;
  if (!wbState.executorTouched) wb$('wb-executor').value = data.delegation?.executor ?? 'qoder';
  const executor = wb$('wb-executor').value;
  const runtime = data.worker.executors[executor] ?? {};
  const models = Array.isArray(runtime.models) ? runtime.models : [];
  const options = [wbOption('', '跟随上方默认模型')];
  for (const model of models) options.push(wbOption(wbModelRoute(model), `${model.name || model.model} · ${model.provider}`));
  if (wbState.singleModel && !models.some(model => wbModelRoute(model) === wbState.singleModel)) {
    const [provider, model] = JSON.parse(wbState.singleModel);
    options.push(wbOption(wbState.singleModel, `${model} · ${provider}（当前不可用）`, true));
  }
  wb$('wb-model').replaceChildren(...options);wb$('wb-model').value = wbState.singleModel;
  const selected = models.find(model => wbModelRoute(model) === wbState.singleModel);
  const efforts = Array.isArray(selected?.efforts) ? selected.efforts : [];
  const effortOptions = [wbOption('', '跟随模型默认')];
  for (const effort of efforts) effortOptions.push(wbOption(effort, effort));
  if (wbState.singleEffort && !efforts.includes(wbState.singleEffort)) effortOptions.push(wbOption(wbState.singleEffort, `${wbState.singleEffort}（当前不可用）`, true));
  wb$('wb-effort').replaceChildren(...effortOptions);wb$('wb-effort').value = wbState.singleEffort;
  wb$('wb-effort').disabled = !selected || !efforts.length || wbState.actionBusy;
  wb$('wb-model-help').textContent = runtime.catalog_error ? `模型目录不可用：${String(runtime.catalog_error).slice(0, 200)}`
    : !runtime.online ? `${executor} 未连接；可保存工作单，但执行前仍需通过真实目录与权限核验。`
    : '单次选择只写入新工作单；已有任务与原会话不会被热切换。';
}

function wbApplyHostSource() {
  if (wbState.sourceTouched) return;
  const context = window.agentsHost?.hostContext ?? {};
  const chat = context.chat_id ?? context.chatId ?? context.thread_id ?? context.threadId
    ?? context.session_id ?? context.sessionId ?? context.CODEX_THREAD_ID ?? context.CODEX_SESSION_ID
    ?? context.chat?.id ?? context.thread?.id;
  const turn = context.turn_id ?? context.turnId ?? context.CODEX_TURN_ID ?? context.turn?.id;
  if (typeof chat === 'string' && chat.trim()) wb$('wb-chat-id').value = chat.trim().slice(0, 200);
  if (typeof turn === 'string' && turn.trim()) wb$('wb-turn-id').value = turn.trim().slice(0, 200);
  wbNote('wb-source-help', wb$('wb-chat-id').value ? '已使用宿主明确提供的来源；可改为手动绑定。' : '宿主未提供来源。请明确绑定 chat_id，或切换“全部/未关联”；不会猜测最新聊天。');
}

function wbSourceInput() {
  const chat_id = wb$('wb-chat-id').value.trim();
  const turn_id = wb$('wb-turn-id').value.trim();
  return { ...(chat_id ? { chat_id } : {}), ...(turn_id ? { turn_id } : {}) };
}

function wbRenderList() {
  const rows = wbState.orders.map(order => {
    const button = document.createElement('button');button.type = 'button';button.className = `wb-task${order.order_id === wbState.selected ? ' active' : ''}`;
    const title = document.createElement('span');title.className = 'wb-task-title';title.textContent = order.title || order.order_id;
    const status = document.createElement('span');status.className = 'wb-task-meta';
    status.textContent = `${order.activity_status ?? order.status} · ${order.executor} · ${order.verification_status === 'verified' ? '人工已核对' : '未核对'}`;
    const source = document.createElement('span');source.className = 'wb-task-meta';
    source.textContent = `来源：${order.source?.chat_id ?? '未关联'} · 请求模型：${order.requested_model ?? '执行端默认'} · 报告模型：${order.reported_model ?? '未提供'}`;
    button.append(title, status, source);
    button.addEventListener('click', () => {
      wbState.selected = order.order_id;wbState.cancelRequested = false;wbState.events = [];
      wbRenderList();void wbLoadDetail();
    });
    return button;
  });
  if (!rows.length) {
    const empty = document.createElement('p');empty.className = 'wb-message';empty.textContent = '当前范围没有任务。';rows.push(empty);
  }
  wb$('wb-list').replaceChildren(...rows);
  wb$('wb-more').hidden = !wbState.nextCursor;
}

async function wbLoadList(append = false) {
  if (wbState.listBusy) return;
  wbState.listBusy = true;
  try {
    const filter = wb$('wb-filter').value;
    const response = await window.agentsHost.call('panel_workbench', {
      action: 'list', filter, ...wbSourceInput(), limit: 20,
      ...(append && wbState.nextCursor ? { cursor: wbState.nextCursor } : {}),
    });
    wbState.orders = append ? [...wbState.orders, ...response.orders] : response.orders;
    wbState.nextCursor = response.next_cursor;
    wbNote('wb-source-help', response.message ?? `共 ${response.total} 个任务；仅加载当前页。`);
    wbRenderList();
  } catch (error) { wbError('wb-source-help', error); }
  finally { wbState.listBusy = false;wbSchedule(); }
}

function wbRenderDetail() {
  const detail = wbState.detail;
  wb$('wb-detail-empty').hidden = Boolean(detail);wb$('wb-detail-content').hidden = !detail;
  if (!detail) return;
  wb$('wb-detail-title').textContent = detail.title;
  wb$('wb-detail-facts').textContent = [
    `状态：${detail.activity_status}（主任务 ${detail.status}）`,
    `来源：${detail.source?.chat_id ?? '未关联'}${detail.source?.turn_id ? ` / ${detail.source.turn_id}` : ''}`,
    `工作目录：${detail.directory ?? '未提供'}`,
    `请求模型：${detail.requested_model ? `${detail.requested_provider}/${detail.requested_model}` : '执行端默认'} · 执行端报告模型：${detail.reported_model ?? '未提供'}`,
    `会话：${detail.conversation_id ?? '未提供'} · 运行中 steer：不支持`,
  ].join('\n');
  wb$('wb-detail-goal').textContent = detail.goal;
  wb$('wb-detail-output').textContent = detail.output_summary || '未提供';
  wb$('wb-detail-error').hidden = !detail.error;wb$('wb-detail-error').textContent = detail.error ?? '';
  wb$('wb-verification').textContent = `执行端自报：${detail.executor_reported_completed ? '已完成' : `未完成（${detail.activity_status}）`} · 人工/Codex 核对：${detail.accepted ? '已人工核对' : '未核对'}。自报完成不会自动判为已验收。`;
  wb$('wb-verification').className = `wb-facts${detail.accepted ? ' wb-verified' : detail.activity_status === 'uncertain' ? ' wb-uncertain' : ''}`;
  wb$('wb-verify').textContent = detail.accepted ? '撤销人工核对' : '标记人工已核对';
  wb$('wb-verify').disabled = wbState.actionBusy || !detail.executor_reported_completed && !detail.accepted;
  const cancelled = detail.activity_status === 'cancelled' || detail.status === 'cancelled';
  const cancelling = !cancelled && (detail.activity_status === 'cancelling' || wbState.cancelRequested);
  wb$('wb-cancel').textContent = cancelled ? '已取消' : cancelling ? '停止请求中…' : '请求停止';
  wb$('wb-cancel').disabled = cancelled || cancelling || wbState.actionBusy || !detail.capabilities.cancel;
  if (cancelled) wbState.cancelRequested = false;
  wb$('wb-append').disabled = wbState.actionBusy;
  wbRenderEvents();
}

function wbRenderEvents() {
  const rows = wbState.events.map(event => {
    const item = document.createElement('li');item.className = 'wb-event';
    const meta = document.createElement('div');meta.className = 'wb-event-meta';
    meta.textContent = `${event.at} · ${event.type}${event.status ? ` · ${event.status}` : ''}${event.tool ? ` · ${event.tool}` : ''}`;
    item.append(meta);
    if (event.text) { const text = document.createElement('p');text.className = 'wb-event-text';text.textContent = event.text;item.append(text); }
    if (event.summary) { const summary = document.createElement('pre');summary.className = 'wb-event-text';summary.textContent = event.summary;item.append(summary); }
    return item;
  });
  wb$('wb-events').replaceChildren(...rows);
  wb$('wb-events-empty').textContent = wbState.events.length ? `${wbState.detail?.events.total ?? wbState.events.length} 条事件；按页读取，思考仅显示执行端公开状态。` : '未提供事件。';
  wb$('wb-events-earlier').hidden = !wbState.eventCursor;
}

async function wbLoadDetail(earlier = false) {
  if (!wbState.selected || wbState.detailBusy) return;
  wbState.detailBusy = true;
  try {
    const detail = await window.agentsHost.call('panel_workbench', {
      action: 'detail', order_id: wbState.selected, event_limit: 30,
      ...(earlier && wbState.eventCursor ? { event_cursor: wbState.eventCursor } : {}),
    });
    wbState.detail = detail;wbState.eventCursor = detail.events.next_cursor;
    wbState.events = earlier ? [...detail.events.events, ...wbState.events] : detail.events.events;
    wbRenderDetail();
  } catch (error) { wbError('wb-action-message', error); }
  finally { wbState.detailBusy = false;wbSchedule(); }
}

async function wbSubmit() {
  if (wbState.actionBusy) return;
  const goal = wb$('wb-goal').value.trim();const directory = wb$('wb-directory').value.trim();
  if (!goal || !directory) { wbNote('wb-submit-message', '请填写实际 goal 和绝对工作目录。');return; }
  wbState.actionBusy = true;wbNote('wb-submit-message', '正在保存新任务工作单…');
  try {
    const payload = {
      action: 'submit', goal, directory, executor: wb$('wb-executor').value,
      ...(wb$('wb-unlinked').checked ? { unlinked: true } : wbSourceInput()),
      ...(wb$('wb-title').value.trim() ? { title: wb$('wb-title').value.trim() } : {}),
      ...(wbState.singleModel ? (() => { const [provider, model] = JSON.parse(wbState.singleModel);return { provider, model }; })() : {}),
      ...(wbState.singleModel && wbState.singleEffort ? { effort: wbState.singleEffort } : {}),
    };
    const response = await window.agentsHost.call('panel_workbench', { ...payload, request_id: wbOperationId('submit', payload) });
    delete wbState.operations.submit;
    wbState.selected = response.order_id;wbState.detail = null;wbState.events = [];wbState.cancelRequested = false;
    wbNote('wb-submit-message', response.message);wb$('wb-goal').value = '';
    await Promise.all([wbLoadList(), wbLoadDetail()]);
  } catch (error) { wbError('wb-submit-message', error); }
  finally { wbState.actionBusy = false;renderWorkbenchModels(window.__wbSnapshot);wbRenderDetail();wbSchedule(); }
}

async function wbAppend() {
  const message = wb$('wb-append-message').value.trim();
  if (!wbState.selected || !message || wbState.actionBusy) { if (!message) wbNote('wb-action-message', '请先填写补充要求。');return; }
  wbState.actionBusy = true;
  try {
    const payload = { action: 'append', order_id: wbState.selected, message };
    const response = await window.agentsHost.call('panel_workbench', { ...payload, request_id: wbOperationId('append', payload) });
    delete wbState.operations.append;
    wb$('wb-append-message').value = '';wbNote('wb-action-message', response.message);
    await Promise.all([wbLoadList(), wbLoadDetail()]);
  } catch (error) { wbError('wb-action-message', error); }
  finally { wbState.actionBusy = false;wbRenderDetail();wbSchedule(); }
}

async function wbCancel() {
  if (!wbState.selected || wbState.actionBusy) return;
  if (typeof window.confirm === 'function' && !window.confirm('确认保存停止请求？只有执行端确认后才会显示已取消。')) return;
  wbState.actionBusy = true;
  try {
    const payload = { action: 'cancel', order_id: wbState.selected };
    const response = await window.agentsHost.call('panel_workbench', { ...payload, request_id: wbOperationId('cancel', payload) });
    delete wbState.operations.cancel;
    wbState.cancelRequested = true;wbNote('wb-action-message', response.message);
    await Promise.all([wbLoadList(), wbLoadDetail()]);
  } catch (error) { wbError('wb-action-message', error); }
  finally { wbState.actionBusy = false;wbRenderDetail();wbSchedule(); }
}

async function wbVerify() {
  if (!wbState.detail || wbState.actionBusy) return;
  wbState.actionBusy = true;
  try {
    const response = await window.agentsHost.call('panel_workbench', {
      action: 'set_verification', order_id: wbState.selected, verified: !wbState.detail.accepted,
    });
    wbNote('wb-action-message', response.message);await Promise.all([wbLoadList(), wbLoadDetail()]);
  } catch (error) { wbError('wb-action-message', error); }
  finally { wbState.actionBusy = false;wbRenderDetail();wbSchedule(); }
}

async function wbRefresh() {
  if (document.hidden) return;
  await Promise.all([wbLoadList(), wbState.selected ? wbLoadDetail() : Promise.resolve()]);
}

function wbSchedule() {
  clearTimeout(wbState.timer);wbState.timer = null;
  if (document.hidden || !window.agentsHost) return;
  const active = wbState.orders.some(order => WB_ACTIVE.has(order.activity_status)) || WB_ACTIVE.has(wbState.detail?.activity_status);
  if (!active) return;
  wbState.timer = setTimeout(() => { wbState.timer = null;void wbRefresh(); }, 2000);
}

async function wbInitialize() {
  wb$('app-title').textContent = 'Agents 协作台（开发版）';document.title = 'Agents 协作台（开发版）';
  wb$('workbench').hidden = false;wb$('delegation-title-text').textContent = '自动派工与默认模型';
  wb$('delegation-switch').hidden = false;wb$('activation-message').hidden = false;
  wb$('delegation-message').textContent = '开启后由 Codex 规划并通过新版协作台派工；默认模型仅用于新任务。';
  wb$('update').hidden = true;
  wb$('usage-help').textContent = '开发版遥测默认 OFF。只有用户明确开启后才发送随机安装 ID 和插件版本；不含代码、提示词、路径或账号。';
  wb$('wb-filter').addEventListener('change', () => { wbState.selected = null;wbState.detail = null;wbState.events = [];wbRenderDetail();void wbLoadList(); });
  for (const id of ['wb-chat-id', 'wb-turn-id']) wb$(id).addEventListener('input', () => { wbState.sourceTouched = true; });
  wb$('wb-bind').addEventListener('click', () => { wbState.selected = null;wbState.detail = null;wbRenderDetail();void wbLoadList(); });
  wb$('wb-refresh').addEventListener('click', () => void wbRefresh());
  wb$('wb-more').addEventListener('click', () => void wbLoadList(true));
  wb$('wb-events-earlier').addEventListener('click', () => void wbLoadDetail(true));
  wb$('wb-submit-button').addEventListener('click', () => void wbSubmit());
  wb$('wb-append').addEventListener('click', () => void wbAppend());
  wb$('wb-cancel').addEventListener('click', () => void wbCancel());
  wb$('wb-verify').addEventListener('click', () => void wbVerify());
  wb$('wb-executor').addEventListener('change', () => {
    wbState.executorTouched = true;wbState.singleModel = '';wbState.singleEffort = '';renderWorkbenchModels(window.__wbSnapshot);
  });
  wb$('wb-model').addEventListener('change', () => { wbState.singleModel = wb$('wb-model').value;wbState.singleEffort = '';renderWorkbenchModels(window.__wbSnapshot); });
  wb$('wb-effort').addEventListener('change', () => { wbState.singleEffort = wb$('wb-effort').value; });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void wbRefresh();else wbSchedule(); });
  window.agentsHost.onClose(() => clearTimeout(wbState.timer));
  await window.agentsHost.ready;wbApplyHostSource();await wbRefresh();
}

if (window.agentsDevelopment) void wbInitialize().catch(error => wbError('wb-source-help', error));
