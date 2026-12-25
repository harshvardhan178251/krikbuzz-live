import { config } from './config.js';
import type { ForcedBall } from './simulator.js';

export type DataMode = 'demo' | 'external';

/**
 * Two explicit modes:
 *  - demo:    the built-in simulator generates complete matches and coordinates.
 *  - external: a licensed provider supplies real deliveries. Nothing is
 *              fabricated when the external feed is unavailable.
 *
 * Real providers (Sportmonks, CricAPI, Roanuz) differ in schema, latency and
 * whether they include ball-tracking coordinates. Implement the mapping in
 * `mapExternalDelivery` after checking the provider's licence and free quota.
 * See docs/DATA_PROVIDERS.md.
 */
export function dataMode(): DataMode {
  return config.dataMode === 'external' && config.dataProviderUrl ? 'external' : 'demo';
}

export async function fetchExternalDelivery(matchId: string): Promise<ForcedBall | null> {
  if (dataMode() !== 'external') return null;
  try {
    const res = await fetch(`${config.dataProviderUrl.replace(/\/$/, '')}/matches/${encodeURIComponent(matchId)}/latest-delivery`, {
      headers: {
        accept: 'application/json',
        ...(config.dataProviderKey ? { authorization: `Bearer ${config.dataProviderKey}` } : {}),
      },
      signal: AbortSignal.timeout(Math.max(2000, config.simIntervalMs - 200)),
    });
    if (!res.ok) throw new Error(`provider HTTP ${res.status}`);
    const raw: any = await res.json();
    return mapExternalDelivery(raw);
  } catch (err) {
    console.warn('[provider] external delivery unavailable, skipping tick:', (err as Error).message);
    return null; // never fabricate a ball in external mode
  }
}

/** Override this mapper for the chosen licensed data provider's payload. */
export function mapExternalDelivery(raw: any): ForcedBall | null {
  if (!raw || typeof raw !== 'object') return null;
  const runs = Number(raw.runs ?? raw.total_runs);
  if (!Number.isFinite(runs)) return null;
  return {
    runs,
    batterRuns: raw.batter_runs === undefined ? undefined : Number(raw.batter_runs),
    wicket: !!raw.wicket || raw.is_wicket === 1,
    wicketType: raw.wicket_type ?? undefined,
    extra: raw.extra_type ?? undefined,
  };
}
