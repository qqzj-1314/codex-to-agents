import { OrderBook } from './orders.mjs';
import { acquireOrderIndex, releaseOrderIndex } from './order-cache.mjs';

// One reader belongs to a long-lived MCP connection or shared backend. Merely
// creating it does no I/O; only listing work acquires the resident index.
export function createRecentOrderReader(home) {
  const book = new OrderBook(home);
  let opening;let closing;let closed = false;
  const index = () => {
    if (closed) throw new Error('Recent work-order reader is closed.');
    if (!opening) {
      const attempt = acquireOrderIndex(home);
      opening = attempt;
      attempt.catch(() => { if (opening === attempt) opening = null; });
    }
    return opening;
  };
  return {
    async list(limit, { cursor = null, filter = 'all', chatId = null, rootsOnly = false } = {}) {
      const current = await index();
      await current.sync();
      if (closed) throw new Error('Recent work-order reader is closed.');
      const allEntries = current.all();
      let entries = allEntries;
      if (rootsOnly) entries = entries.filter(entry => entry.kind === 'work_submit');
      if (filter === 'chat') entries = entries.filter(entry => entry.source?.chat_id === chatId);
      else if (filter === 'unlinked') entries = entries.filter(entry => !entry.source?.chat_id);
      const total = entries.length;
      entries.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.order_id.localeCompare(a.order_id));
      if (cursor) entries = entries.filter(entry => entry.created_at < cursor.created_at
        || entry.created_at === cursor.created_at && entry.order_id < cursor.order_id);
      const selected = entries.slice(0, limit + 1);
      const hasMore = selected.length > limit;
      if (hasMore) selected.length = limit;
      // Goals and outputs are never needed for this summary. Only the selected
      // page's states are read to get fresh status and the short progress tail.
      const orders = await Promise.all(selected.map(async entry => {
        const state = await book.state(entry.order_id);
        const updates = rootsOnly ? allEntries.filter(item => item.kind === 'work_update' && item.target_order === entry.order_id) : [];
        const active = updates.find(item => !['completed', 'failed', 'cancelled', 'blocked'].includes(item.status));
        const updateVersions = state?.verification?.update_versions;
        const reviewStale = state?.verification?.status === 'verified' && (updateVersions
          ? updates.length !== Object.keys(updateVersions).length || updates.some(item => {
            const previous = updateVersions[item.order_id];
            return !previous || previous.status !== item.status || previous.updated_at !== item.updated_at;
          })
          : updates.some(item => Date.parse(item.updated_at ?? '') > Date.parse(state?.verification?.at ?? '')));
        return {
          order_id: entry.order_id, executor: state?.executor ?? entry.executor, kind: entry.kind,
          status: state?.status ?? 'queued', conversation_id: state?.conversation_id ?? null,
          progress: state?.progress?.slice(-250) ?? '', created_at: entry.created_at,
          updated_at: state?.updated_at ?? entry.updated_at ?? null,
          title: entry.title, directory: state?.directory ?? entry.directory,
          source: entry.source ?? null, requested_model: entry.requested_model ?? null,
          requested_provider: entry.requested_provider ?? null,
          reported_model: state?.native_model ?? state?.reported_model ?? entry.reported_model ?? null,
          activity_status: ['cancelling', 'cancelled'].includes(state?.status) ? state.status : active?.status ?? state?.status ?? 'queued',
          activity_order_id: ['cancelling', 'cancelled'].includes(state?.status) ? entry.order_id : active?.order_id ?? entry.order_id,
          verification_status: state?.verification?.status === 'verified' && !reviewStale ? 'verified' : 'unverified',
        };
      }));
      const last = selected.at(-1);
      return {
        total, orders, worker: await book.runtimes(), has_more: hasMore,
        next_cursor: hasMore && last ? Buffer.from(JSON.stringify({ created_at: last.created_at, order_id: last.order_id })).toString('base64url') : null,
      };
    },
    async related(targetOrder, limit = 20) {
      const current = await index();
      await current.sync();
      if (closed) throw new Error('Recent work-order reader is closed.');
      return current.all().filter(entry => entry.kind === 'work_update' && entry.target_order === targetOrder)
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.order_id.localeCompare(b.order_id))
        .slice(-limit);
    },
    close() {
      closed = true;
      return closing ??= (async () => {
        const acquired = await opening?.catch(() => null);
        opening = null;
        if (acquired) await releaseOrderIndex(acquired);
      })();
    },
  };
}
