import { createHash } from 'node:crypto';

export const MAX_ORDER_EVENTS = 100;
export const MAX_EVENT_TEXT = 2000;
export const MAX_EVENT_SUMMARY = 800;
const TRUNCATED = '… [已截断]';

export function safeText(value, limit = MAX_EVENT_TEXT) {
  let text = String(value ?? '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[已隐藏私钥]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已隐藏]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[已隐藏]@')
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|authorization|password|passwd|secret|credential)["']?\s*[:=]\s*)(["'])[\s\S]*?\2/gi, '$1$2[已隐藏]$2')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|authorization|password|passwd|secret|credential)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[已隐藏]')
    .replace(/(--(?:api[_-]?key|token|password|secret)(?:\s+|=))[^\s]+/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g, '[已隐藏]');
  if (text.length > limit) text = text.slice(0, limit) + TRUNCATED;
  return text;
}

const eventType = value => ['status', 'text', 'tool', 'result', 'error', 'verification', 'source', 'model'].includes(value) ? value : 'status';
const eventStatus = value => typeof value === 'string' && /^[a-z_]{1,40}$/.test(value) ? value : undefined;

export function sanitizeEvent(event, fallbackId = true) {
  const type = eventType(event?.type);
  const value = {
    event_id: typeof event?.event_id === 'string' && event.event_id ? safeText(event.event_id, 180) : null,
    at: Number.isFinite(Date.parse(event?.at)) ? new Date(event.at).toISOString() : new Date().toISOString(),
    type,
    ...(eventStatus(event?.status) ? { status: event.status } : {}),
    ...(typeof event?.tool === 'string' && event.tool ? { tool: safeText(event.tool, 80) } : {}),
    ...(event?.text !== undefined && event?.text !== null && String(event.text) ? { text: safeText(event.text, MAX_EVENT_TEXT) } : {}),
    ...(event?.summary !== undefined && event?.summary !== null && String(event.summary) ? { summary: safeText(event.summary, MAX_EVENT_SUMMARY) } : {}),
  };
  if (!value.event_id && fallbackId) {
    const digest = createHash('sha256').update(JSON.stringify([value.type, value.status, value.tool, value.text, value.summary])).digest('hex').slice(0, 24);
    value.event_id = `auto:${digest}`;
  }
  return value;
}

export function recordReceiptEvent(receipt, event) {
  const value = sanitizeEvent(event);
  receipt.events = Array.isArray(receipt.events) ? receipt.events : [];
  receipt.event_seq = Number.isInteger(receipt.event_seq) ? receipt.event_seq : 0;
  const index = receipt.events.findIndex(item => item?.event_id === value.event_id);
  if (index >= 0) receipt.events[index] = { ...value, seq: receipt.events[index].seq };
  else {
    receipt.event_seq += 1;
    receipt.events.push({ ...value, seq: receipt.event_seq });
  }
  if (receipt.events.length > MAX_ORDER_EVENTS) {
    receipt.events_dropped = (receipt.events_dropped ?? 0) + receipt.events.length - MAX_ORDER_EVENTS;
    receipt.events = receipt.events.slice(-MAX_ORDER_EVENTS);
  }
  return value;
}

export function orderEventVersion(events) {
  const value = (Array.isArray(events) ? events : []).map(event => [
    event?.event_id, event?.type, event?.status, event?.tool, event?.text, event?.summary,
  ]);
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function mergeOrderEvents(before = [], incoming = [], { eventSeq = 0, dropped = 0, retired = [], status, statusChanged = false, at, progress } = {}) {
  const events = [];
  const byId = new Map();
  const retiredIds = new Set(retired);
  let seq = Number.isInteger(eventSeq) ? eventSeq : 0;
  for (const [index, raw] of (Array.isArray(before) ? before : []).entries()) {
    const event = sanitizeEvent({ type: raw?.type ?? 'status', ...raw }, false);
    event.event_id ??= `legacy:${index}`;
    event.seq = Number.isInteger(raw?.seq) ? raw.seq : index + 1;
    seq = Math.max(seq, event.seq);
    events.push(event);byId.set(event.event_id, event);
  }
  const add = raw => {
    const event = sanitizeEvent(raw);
    const previous = byId.get(event.event_id);
    if (previous) {
      event.seq = previous.seq;
      events[events.indexOf(previous)] = event;
    } else {
      if (retiredIds.has(event.event_id)) return;
      event.seq = ++seq;
      events.push(event);
    }
    byId.set(event.event_id, event);
  };
  for (const event of Array.isArray(incoming) ? incoming : []) add(event);
  if (statusChanged || !events.length) add({ event_id: `status:${status ?? 'unknown'}:${seq + 1}`, at, type: 'status', status, text: progress });
  if (events.length > MAX_ORDER_EVENTS) {
    const count = events.length - MAX_ORDER_EVENTS;
    const removed = events.splice(0, count);
    for (const event of removed) retiredIds.add(event.event_id);
    dropped += count;
  }
  return { events, eventSeq: seq, dropped, retired: [...retiredIds].slice(-MAX_ORDER_EVENTS * 2) };
}

export function toolSummary(name, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return safeText(input ?? '', MAX_EVENT_SUMMARY);
  const path = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof path === 'string') return safeText(path, MAX_EVENT_SUMMARY);
  if (typeof input.command === 'string') return safeText(input.command, MAX_EVENT_SUMMARY);
  const pattern = input.pattern ?? input.glob;
  if (typeof pattern === 'string') return safeText(`${pattern}${typeof input.path === 'string' ? ` · ${input.path}` : ''}`, MAX_EVENT_SUMMARY);
  if (name === 'Bash' && typeof input.cmd === 'string') return safeText(input.cmd, MAX_EVENT_SUMMARY);
  try { return safeText(JSON.stringify(input), MAX_EVENT_SUMMARY); }
  catch { return '[无法序列化的工具输入]'; }
}

export function toolResultText(content) {
  if (typeof content === 'string') return safeText(content);
  if (Array.isArray(content)) return safeText(content.map(item => typeof item === 'string' ? item : item?.type === 'text' ? item.text : '').filter(Boolean).join('\n'));
  if (content && typeof content === 'object' && typeof content.text === 'string') return safeText(content.text);
  return '';
}
