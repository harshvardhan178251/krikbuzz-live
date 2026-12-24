import { config } from './config.js';
import { bus } from './bus.js';
import { socketStats } from './ws.js';
import { queueStats } from './jobs.js';
import { getOutboxPendingCount } from './db.js';
import { getCachedAnalytics } from './analyticsService.js';

const counters = new Map<string, number>();

export function inc(name: string, by = 1) {
  counters.set(name, (counters.get(name) ?? 0) + by);
}

function safeName(name: string) {
  return name.replace(/[^a-zA-Z0-9_:]/g, '_');
}

/** Minimal Prometheus text exposition format; no extra dependency required. */
export async function renderMetrics(): Promise<string> {
  const lines: string[] = ['# TYPE krikbuzz_counter counter'];
  for (const [name, value] of counters) {
    lines.push(`krikbuzz_${safeName(name)}_total ${value}`);
  }
  const mem = process.memoryUsage();
  const analytics = getCachedAnalytics('demo');
  lines.push('# TYPE krikbuzz_gauge gauge');
  lines.push(`krikbuzz_ws_active_clients ${socketStats().activeClients}`);
  lines.push(`krikbuzz_ws_slow_clients_closed ${socketStats().slowClientsClosed}`);
  lines.push(`krikbuzz_ai_queue_depth ${queueStats().depth}`);
  lines.push(`krikbuzz_outbox_pending ${await getOutboxPendingCount()}`);
  lines.push(`krikbuzz_heap_bytes ${mem.heapUsed}`);
  lines.push(`krikbuzz_rss_bytes ${mem.rss}`);
  lines.push(`krikbuzz_analytics_as_of_seq ${analytics?.asOfSeq ?? 0}`);
  lines.push(`krikbuzz_redis_up ${bus.usesRedis ? 1 : 0}`);
  lines.push(`krikbuzz_simulator_enabled ${config.simulatorEnabled ? 1 : 0}`);
  return lines.join('\n') + '\n';
}
