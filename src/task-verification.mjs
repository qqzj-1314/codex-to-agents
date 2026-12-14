const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'blocked']);
const active = record => !TERMINAL.has(record.state?.status ?? 'queued');
const chronological = (a, b) => String(a.request.created_at).localeCompare(String(b.request.created_at)) || a.request.id.localeCompare(b.request.id);

export function completionSnapshot(records) {
  if (!records.length) throw new Error('任务不存在。');
  const [root, ...updates] = records;
  updates.sort(chronological);
  const current = updates.filter(active).at(-1);
  const lastAppend = updates.filter(record => record.request.payload.action === 'append').at(-1);
  const effective = ['cancelling', 'cancelled'].includes(root.state?.status)
    ? root : current ?? lastAppend ?? root;
  return {
    status: effective.state?.status ?? 'queued',
    completed: effective.state?.status === 'completed',
    activity_order_id: effective.request.id,
    version: JSON.stringify([
      root.request.id, root.state?.status ?? 'queued', root.state?.native_model ?? root.state?.reported_model ?? null, root.state?.output ?? null,
      updates.map(record => [record.request.id, record.state?.status ?? 'queued', record.state?.updated_at ?? null]),
    ]),
  };
}
