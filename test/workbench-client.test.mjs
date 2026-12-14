import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const settle = async () => { for (let index = 0; index < 8; index++) await new Promise(resolve => setImmediate(resolve)); };

function detail(orderId) {
  return {
    order_id: orderId, kind: 'work_submit', created_at: '2026-01-01T00:00:00.000Z', title: '<img src=x> synthetic',
    goal: '<script>not html</script>', directory: 'C:\\synthetic', executor: 'qoder', source: { chat_id: 'chat-1', turn_id: 'turn-1' },
    requested_provider: 'qoder', requested_model: 'One-Off', reported_model: 'Actual-Model', route: { provider: 'qoder', model: 'One-Off' },
    conversation_id: 'native-1', status: 'executing', activity_status: 'executing', progress: 'working', error: null,
    output_summary: '', updates: [], verification: { status: 'unverified' }, executor_reported_completed: false, accepted: false,
    capabilities: { append: true, cancel: true, steer: false },
    events: { events: [{ event_id: 'e1', at: '2026-01-01T00:00:01.000Z', type: 'text', text: '<b>safe text</b>', order_id: orderId, seq: 1 }], has_more: false, next_cursor: null, total: 1, omitted: 0 },
  };
}

async function fixture(t, { hostContext = { threadId: 'chat-1', turnId: 'turn-1' } } = {}) {
  const elements = new Map();const documentEvents = new Map();const timers = new Map();let nextTimer = 1;
  const element = () => ({
    checked: false, disabled: false, hidden: false, open: false, value: '', textContent: '', className: '', children: [],
    classList: { toggle() {}, remove() {} },
    append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
    addEventListener(name, callback) { this[name] = callback; },
  });
  const document = {
    hidden: false, title: '', documentElement: { style: {} },
    getElementById(id) { if (!elements.has(id)) elements.set(id, element());return elements.get(id); },
    createElement: element, addEventListener(name, callback) { documentEvents.set(name, callback); },
  };
  document.getElementById('wb-filter').value = 'chat';document.getElementById('wb-executor').value = 'qoder';
  const orderId = '00000000-0000-4000-8000-000000000001';
  let operationId = 1;
  let currentDetail = detail(orderId);const calls = [];
  const list = input => {
    if (input.filter === 'chat' && !input.chat_id) return { source_required: true, message: '请明确绑定，不猜测最新聊天。', orders: [], total: 0, has_more: false, next_cursor: null };
    return { source_required: false, orders: [{ order_id: orderId, title: '<img src=x> synthetic', status: 'executing', activity_status: 'executing', executor: 'qoder',
      source: { chat_id: 'chat-1' }, requested_model: 'One-Off', reported_model: 'Actual-Model', verification_status: 'unverified' }], total: 1, has_more: false, next_cursor: null };
  };
  const host = {
    ready: Promise.resolve(), hostContext, onClose() {},
    async call(name, input) {
      calls.push({ name, input: JSON.parse(JSON.stringify(input)) });
      if (name === 'panel_snapshot') return {
        delegation: { enabled: false, executor: 'qoder' }, usage: { enabled: false }, activation: { status: 'manual' },
        worker: { executors: { qoder: { online: true, models: [{ provider: 'qoder', model: 'One-Off', name: 'One Off', efforts: ['low'] }] } } },
      };
      if (name === 'panel_workbench') {
        if (input.action === 'list') return list(input);
        if (input.action === 'detail') return structuredClone(currentDetail);
        if (['submit', 'append', 'cancel', 'set_verification'].includes(input.action)) {
          if (input.action === 'cancel') { currentDetail.activity_status = 'cancelling';currentDetail.status = 'cancelling'; }
          return { order_id: orderId, message: `${input.action} saved`, cancellation_confirmed: false };
        }
      }
      if (name === 'panel_update') throw new Error('development update must not be called');
      if (name === 'panel_settings') return { enabled: input.enabled, executor: input.executor };
      throw new Error(`unexpected ${name}`);
    },
  };
  const window = {
    agentsDevelopment: true, agentsHost: host, confirm: () => true,
    crypto: { randomUUID: () => `10000000-0000-4000-8000-${String(operationId++).padStart(12, '0')}` },
    addEventListener() {},
  };
  const sources = await Promise.all(['monitor-client.js', 'workbench-client.js'].map(name => readFile(new URL(`../src/${name}`, import.meta.url), 'utf8')));
  vm.runInNewContext(sources.join('\n'), {
    window, document, setTimeout(callback) { const id = nextTimer++;timers.set(id, callback);return id; }, clearTimeout(id) { timers.delete(id); },
  });
  await settle();
  t.after(() => { currentDetail = null;timers.clear(); });
  return {
    $: id => document.getElementById(id), calls, orderId,
    setDetail(value) { currentDetail = { ...currentDetail, ...value }; },
  };
}

test('development UI uses host source, safe text, one-off model, append, cancellation and explicit review', async t => {
  const f = await fixture(t);
  assert.equal(f.$('workbench').hidden, false);assert.equal(f.$('wb-chat-id').value, 'chat-1');
  assert.equal(f.$('delegation-switch').disabled, false);assert.equal(f.$('auto-update-switch').disabled, true);
  assert.equal(f.$('delegation-switch').hidden, false);assert.equal(f.$('activation-message').hidden, false);
  assert.equal(f.$('usage-switch').checked, false);assert.ok(!f.calls.some(call => call.name === 'panel_update'));
  const firstTask = f.$('wb-list').children[0];assert.equal(firstTask.children[0].textContent, '<img src=x> synthetic');
  firstTask.click();await settle();
  assert.match(f.$('wb-detail-facts').textContent, /One-Off/);assert.match(f.$('wb-detail-facts').textContent, /Actual-Model/);
  assert.equal(f.$('wb-detail-goal').textContent, '<script>not html</script>');
  assert.equal(f.$('wb-events').children[0].children[1].textContent, '<b>safe text</b>');
  assert.equal(f.$('wb-verify').disabled, true);

  f.$('wb-model').value = JSON.stringify(['qoder', 'One-Off']);f.$('wb-model').change();
  f.$('wb-effort').value = 'low';f.$('wb-effort').change();
  f.$('wb-goal').value = 'synthetic goal';f.$('wb-directory').value = 'C:\\synthetic';
  f.$('wb-submit-button').click();await settle();
  const submitted = f.calls.filter(call => call.name === 'panel_workbench' && call.input.action === 'submit').at(-1);
  assert.equal(submitted.input.action, 'submit');assert.equal(submitted.input.model, 'One-Off');assert.equal(submitted.input.effort, 'low');
  assert.equal(submitted.input.chat_id, 'chat-1');assert.ok(submitted.input.request_id);
  assert.ok(!f.calls.some(call => call.name === 'panel_settings' && call.input.route), 'one-off model does not rewrite global defaults');

  f.$('wb-append-message').value = 'continue';f.$('wb-append').click();await settle();
  const appended = f.calls.filter(call => call.name === 'panel_workbench' && call.input.action === 'append').at(-1);
  assert.equal(appended.input.message, 'continue');assert.equal(appended.input.model, undefined);
  assert.ok(appended.input.request_id);assert.notEqual(appended.input.request_id, appended.input.order_id);

  f.$('wb-cancel').click();await settle();
  assert.equal(f.$('wb-cancel').textContent, '停止请求中…');
  const cancelCall = f.calls.find(call => call.name === 'panel_workbench' && call.input.action === 'cancel');
  assert.ok(cancelCall);assert.notEqual(cancelCall.input.request_id, cancelCall.input.order_id);
  f.setDetail({ status: 'cancelled', activity_status: 'cancelled', capabilities: { append: true, cancel: false, steer: false } });
  f.$('wb-refresh').click();await settle();assert.equal(f.$('wb-cancel').textContent, '已取消');

  f.setDetail({ status: 'completed', activity_status: 'completed', executor_reported_completed: true });
  f.$('wb-refresh').click();await settle();assert.equal(f.$('wb-verify').disabled, false);
  f.$('wb-verify').click();await settle();
  assert.equal(f.calls.some(call => call.name === 'panel_workbench' && call.input.action === 'set_verification' && call.input.verified === true), true);
});

test('development UI saves the automatic delegation switch without submitting a task', async t => {
  const f = await fixture(t);
  f.$('delegation-switch').checked = true;f.$('delegation-switch').change();await settle();
  const settings = f.calls.filter(call => call.name === 'panel_settings');
  assert.equal(settings.length, 1);assert.equal(settings[0].input.enabled, true);
  assert.equal(settings[0].input.executor, 'qoder');
  assert.ok(!f.calls.some(call => call.name === 'panel_workbench' && call.input.action === 'submit'));
});

test('missing host source requires an explicit choice and can switch to unlinked without guessing', async t => {
  const f = await fixture(t, { hostContext: {} });
  assert.equal(f.$('wb-chat-id').value, '');assert.match(f.$('wb-source-help').textContent, /猜测最新聊天/);
  assert.equal(f.$('wb-list').children[0].textContent, '当前范围没有任务。');
  f.$('wb-filter').value = 'unlinked';f.$('wb-filter').change();await settle();
  const listed = f.calls.filter(call => call.name === 'panel_workbench' && call.input.action === 'list').at(-1);
  assert.equal(listed.input.filter, 'unlinked');
  assert.ok(!listed.input.chat_id);
});
