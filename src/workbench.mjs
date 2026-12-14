import { Buffer } from 'node:buffer';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { EXECUTORS } from './executors.mjs';
import { OrderBook, sourceSchema } from './orders.mjs';
import { readDelegation, assertPermissionDispatchable } from './delegation.mjs';
import { createRecentOrderReader } from './recent-orders.mjs';
import { safeText, sanitizeEvent } from './order-events.mjs';
import { completionSnapshot } from './task-verification.mjs';

const identifier = z.string().trim().min(1).max(200);
const cursor = z.string().max(2048).optional();
export const workbenchInputSchema = z.object({
  action: z.enum(['list', 'detail', 'submit', 'append', 'cancel', 'set_verification']),
  order_id: z.uuid().optional(), request_id: z.uuid().optional(),
  filter: z.enum(['chat', 'all', 'unlinked']).optional(),
  chat_id: identifier.optional(), turn_id: identifier.optional(), unlinked: z.boolean().optional(),
  cursor, event_cursor: cursor,
  limit: z.number().int().min(1).max(50).optional(),
  event_limit: z.number().int().min(1).max(50).optional(),
  executor: z.enum(EXECUTORS).optional(),
  goal: z.string().trim().min(1).max(50000).optional(),
  title: z.string().trim().min(1).max(100).optional(),
  directory: z.string().trim().min(1).max(4096).optional(),
  provider: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  effort: z.string().trim().min(1).max(100).optional(),
  message: z.string().trim().min(1).max(50000).optional(),
  verified: z.boolean().optional(), note: z.string().trim().min(1).max(500).optional(),
}).strict();

const decode = (value, label) => {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    return parsed;
  } catch { throw new Error(`${label}无效，请重新读取任务列表或事件。`); }
};
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const orderCursor = value => {
  if (!value) return null;
  const parsed = decode(value, '任务分页游标');
  if (Object.keys(parsed).sort().join(',') !== 'created_at,order_id'
      || !z.uuid().safeParse(parsed.order_id).success || !Number.isFinite(Date.parse(parsed.created_at))) throw new Error('任务分页游标无效，请重新读取任务列表。');
  return { created_at: new Date(parsed.created_at).toISOString(), order_id: parsed.order_id };
};

const outputText = output => {
  if (typeof output === 'string') return output;
  if (!output || typeof output !== 'object') return '';
  for (const key of ['text', 'summary', 'message']) if (typeof output[key] === 'string') return output[key];
  return '';
};
const bounded = (value, limit) => {
  const raw = String(value ?? '');
  return { text: safeText(raw, limit), truncated: raw.length > limit };
};
const stateSummary = state => ({
  status: state?.status ?? 'queued', updated_at: state?.updated_at ?? null,
  progress: bounded(state?.progress ?? '', 1000).text,
  error: state?.error ? bounded(state.error, 2000).text : null,
  output_summary: bounded(outputText(state?.output), 4000).text,
});
function eventCompare(a, b) {
  return a.at.localeCompare(b.at) || a.order_id.localeCompare(b.order_id)
    || a.seq - b.seq || a.event_id.localeCompare(b.event_id);
}
function eventCursor(value) {
  if (!value) return null;
  const parsed = decode(value, '事件分页游标');
  if (!Number.isFinite(Date.parse(parsed.at)) || !z.uuid().safeParse(parsed.order_id).success
      || !Number.isInteger(parsed.seq) || parsed.seq < 0 || typeof parsed.event_id !== 'string') throw new Error('事件分页游标无效，请重新读取任务详情。');
  return { at: new Date(parsed.at).toISOString(), order_id: parsed.order_id, seq: parsed.seq, event_id: parsed.event_id };
}
function eventPage(records, { before, limit }) {
  const all = [];
  for (const { request, state } of records) {
    const events = Array.isArray(state?.events) ? state.events : [];
    events.forEach((raw, index) => {
      const event = sanitizeEvent({ type: raw?.type ?? 'status', ...raw }, false);
      event.event_id ??= `legacy:${request.id}:${index}`;
      all.push({ ...event, order_id: request.id, seq: Number.isInteger(raw?.seq) ? raw.seq : index + 1 });
    });
  }
  all.sort(eventCompare);
  const retained = all.slice(-300);
  let filtered = retained;
  if (before) filtered = retained.filter(event => eventCompare(event, before) < 0);
  const events = filtered.slice(-limit);
  const hasMore = filtered.length > events.length;
  return {
    events, has_more: hasMore,
    next_cursor: hasMore && events.length ? encode({
      at: events[0].at, order_id: events[0].order_id, seq: events[0].seq, event_id: events[0].event_id,
    }) : null,
    total: all.length, omitted: all.length - retained.length,
  };
}

export class Workbench {
  constructor(home, { onOrder, recentOrders } = {}) {
    this.home = resolve(home);
    this.book = new OrderBook(this.home);
    this.onOrder = onOrder;
    this.reader = recentOrders ?? createRecentOrderReader(this.home);
    this.ownsReader = !recentOrders;
  }

  async list({ filter = 'chat', chat_id, cursor: rawCursor, limit = 20 } = {}) {
    if (filter === 'chat' && !chat_id) return {
      source_required: true, message: '未获得宿主来源聊天。请明确输入并绑定 chat_id，或切换到“全部/未关联”；不会猜测最新聊天。',
      filter, chat_id: null, orders: [], total: 0, has_more: false, next_cursor: null,
    };
    const page = await this.reader.list(limit, { filter, chatId: chat_id, rootsOnly: true, cursor: orderCursor(rawCursor) });
    return {
      source_required: false, filter, chat_id: chat_id ?? null,
      orders: page.orders.map(order => ({
        ...order, title: safeText(order.title, 140), progress: safeText(order.progress, 300),
        directory: order.directory ? safeText(order.directory, 4096) : null,
      })),
      total: page.total, has_more: page.has_more, next_cursor: page.next_cursor,
    };
  }

  async detail({ order_id, event_cursor: rawCursor, event_limit = 30 } = {}) {
    if (!order_id) throw new Error('读取任务详情需要 order_id。');
    const request = await this.book.request(order_id);
    if (!request || request.kind !== 'work_submit') throw new Error('任务不存在或不是可查看的主任务。');
    const state = await this.book.state(order_id) ?? { status: 'queued', events: [] };
    const related = await this.reader.related(order_id, 21);
    const updatesTruncated = related.length > 20;
    if (updatesTruncated) related.splice(0, related.length - 20);
    const records = [{ request, state }];
    for (const entry of related) {
      const updateRequest = await this.book.request(entry.order_id);
      if (!updateRequest) continue;
      records.push({ request: updateRequest, state: await this.book.state(entry.order_id) ?? { status: 'queued', events: [] } });
    }
    const updates = records.slice(1).map(({ request: item, state: current }) => ({
      order_id: item.id, action: item.payload.action, created_at: item.created_at,
      message: item.payload.message ? bounded(item.payload.message, 2000).text : null,
      ...stateSummary(current),
    }));
    const snapshot = completionSnapshot(records);
    const goal = bounded(request.payload.goal, 12000);
    const verification = state.verification?.status === 'verified' ? state.verification : { status: 'unverified' };
    return {
      order_id, kind: request.kind, created_at: request.created_at,
      title: safeText(request.payload.title ?? request.payload.goal.slice(0, 100), 140),
      goal: goal.text, goal_truncated: goal.truncated,
      directory: request.payload.directory ? safeText(request.payload.directory, 4096) : state.directory ?? null,
      executor: request.payload.executor ?? 'dsh', source: request.payload.source ?? null,
      requested_provider: request.payload.provider ?? null, requested_model: request.payload.model ?? null,
      reported_model: state.native_model ?? state.reported_model ?? null,
      route: state.route ?? null, conversation_id: state.conversation_id ?? null,
      ...stateSummary(state),
      activity_status: updatesTruncated ? 'uncertain' : snapshot.status, activity_order_id: snapshot.activity_order_id,
      updates, updates_truncated: updatesTruncated,
      verification, result_version: snapshot.version,
      executor_reported_completed: !updatesTruncated && snapshot.completed,
      accepted: !updatesTruncated && verification.status === 'verified' && verification.result_version === snapshot.version,
      capabilities: { append: true, cancel: !['completed', 'failed', 'cancelled', 'blocked'].includes(snapshot.status), steer: false },
      events: eventPage(records, { before: eventCursor(rawCursor), limit: event_limit }),
    };
  }

  async submit(input) {
    if (!input.goal || !input.directory) throw new Error('手动提交需要 goal 和 directory。');
    if (input.request_id && input.order_id && input.request_id !== input.order_id) throw new Error('手动提交的 order_id 与 request_id 必须一致，或只提供其中一个。');
    if (!isAbsolute(input.directory)) throw new Error('任务工作目录必须是绝对路径。');
    if (input.turn_id && !input.chat_id) throw new Error('turn_id 必须与明确的 chat_id 一起绑定。');
    if (input.unlinked && (input.chat_id || input.turn_id)) throw new Error('不关联来源与 chat_id/turn_id 不能同时指定。');
    if ((input.provider && !input.model) || (!input.provider && input.model)) throw new Error('单次模型必须同时提供 provider 和 model。');
    if (input.effort && !input.model) throw new Error('单次思考强度必须与单次模型一起指定。');
    const source = input.unlinked ? null : input.chat_id
      ? sourceSchema.parse({ chat_id: input.chat_id, ...(input.turn_id ? { turn_id: input.turn_id } : {}) }) : null;
    const requestId = input.request_id ?? input.order_id;
    // A request whose work order is already saved is answered by that order. Its
    // route, source and permission gate stay exactly as the first submission set
    // them: a board default changed afterwards, a new permission choice, or an
    // executor that has since gone offline must not re-price or block a retry of
    // work that is already queued. OrderBook still refuses changed arguments.
    const existing = requestId ? await this.book.request(requestId) : null;
    const preference = existing ? null : await readDelegation(this.home);
    const executor = input.executor ?? preference?.executor;
    const pinned = preference && input.model === undefined && input.provider === undefined && input.effort === undefined
      && preference.executor === executor && preference.route;
    const provider = input.provider ?? (pinned ? preference.route.provider : undefined);
    const model = input.model ?? (pinned ? preference.route.model : undefined);
    const effort = input.effort ?? (pinned ? preference.effort : undefined);
    if (!existing) await assertPermissionDispatchable(this.home, executor);
    const order = await this.book.submit('work_submit', {
      ...(requestId ? { order_id: requestId } : {}),
      ...(executor ? { executor } : {}), goal: input.goal, directory: input.directory,
      ...(input.title ? { title: input.title } : {}), ...(provider && model ? { provider, model } : {}),
      ...(effort ? { effort } : {}), ...(source ? { source } : {}),
    }, { intent: input });
    if (!order.reused) this.onOrder?.();
    const saved = (await this.book.request(order.order_id)).payload;
    return { ...order, request_id: order.order_id, operation: 'submitted', source: saved.source ?? null, requested_provider: saved.provider ?? null, requested_model: saved.model ?? null,
      message: '任务工作单已保存； queued 仅表示已入队，不代表执行端已接收或完成。' };
  }

  async update(action, input) {
    if (!input.order_id) throw new Error('补充或停止需要 order_id。');
    const target = await this.book.request(input.order_id);
    if (!target || target.kind !== 'work_submit') throw new Error('目标主任务不存在。');
    if (action === 'append' && !input.message) throw new Error('补充任务需要 message。');
    if (input.request_id && input.request_id === input.order_id) throw new Error('补充/停止的 request_id 必须是独立于目标 order_id 的新 UUID。');
    const order = await this.book.submit('work_update', {
      ...(input.request_id ? { order_id: input.request_id } : {}),
      target_order: input.order_id, action, ...(action === 'append' ? { message: input.message } : {}),
    });
    if (!order.reused) this.onOrder?.();
    return {
      ...order, request_id: order.order_id, operation: action === 'append' ? 'append_queued' : 'cancellation_queued', target_order: input.order_id,
      cancellation_confirmed: false,
      message: action === 'append'
        ? '补充工作单已保存，将沿用原会话和原模型；运行中不会执行 steer。'
        : '停止请求工作单已保存，正在等待执行端确认；此回执不表示任务已经停止。',
    };
  }

  async verify(input) {
    if (!input.order_id || typeof input.verified !== 'boolean') throw new Error('核对操作需要 order_id 和 verified。');
    await this.book.setVerification(input.order_id, {
      verified: input.verified, reviewer: 'user', ...(input.note ? { note: safeText(input.note, 500) } : {}),
    });
    const detail = await this.detail({ order_id: input.order_id, event_limit: 1 });
    return { order_id: input.order_id, verification: detail.verification, accepted: detail.accepted,
      message: input.verified
        ? detail.accepted ? '已记录人工核对当前结果版本；执行端自报与人工核对仍分别显示。' : '任务或补充已变化，本次核对未生效，请重新读取。'
        : '已撤销人工核对标记。' };
  }

  close() { return this.ownsReader ? this.reader.close() : Promise.resolve(); }
}
