import { randomUUID } from 'node:crypto';
import { bus } from './bus.js';
import { config } from './config.js';
import { getSql, insertBall, getMatch, toBallMessage, updateMatch } from './db.js';
import { classifyDelivery } from './cricket.js';
import type { ExternalDelivery } from './providers/base.js';
import { deliveryFingerprint } from './providers/base.js';
import { SportmonksProvider } from './providers/sportmonks.js';
import type { CricketDataProvider } from './providers/base.js';

export type ProviderAction =
  | { action: 'inserted'; seq: number; externalDeliveryId: string }
  | { action: 'duplicate'; seq: number; externalDeliveryId: string }
  | { action: 'corrected'; seq: number; externalDeliveryId: string; beforeRuns: number; afterRuns: number }
  | { action: 'ignored'; reason: string };

let activeProvider: CricketDataProvider | null = null;

export function getProvider(): CricketDataProvider | null {
  if (!activeProvider && config.dataMode === 'external' && config.dataProviderUrl) {
    const url = config.dataProviderUrl;
    activeProvider = url.includes('sportmonks.com')
      ? new SportmonksProvider(url, config.dataProviderKey)
      : new SportmonksProvider(url, config.dataProviderKey);
  }
  return activeProvider;
}

export function setProvider(p: CricketDataProvider | null) { activeProvider = p; }

export async function mapExternalMatch(externalId: string, internalId: string, matchId?: string) {
  await getSql().execute(
    `INSERT INTO external_id_map (entity_type,external_id,internal_id,match_id) VALUES ('match',?,?,?)
     ON CONFLICT(entity_type,external_id) DO UPDATE SET internal_id=excluded.internal_id`,
    [externalId, internalId, matchId ?? internalId]
  );
}

export async function getInternalMatchId(externalId: string): Promise<string | null> {
  const row = await getSql().one('SELECT internal_id FROM external_id_map WHERE entity_type=? AND external_id=?', ['match', externalId]);
  return row ? String(row.internal_id) : null;
}

export async function getExternalMatchId(internalId: string): Promise<string | null> {
  const row = await getSql().one('SELECT external_id FROM external_id_map WHERE entity_type=? AND internal_id=?', ['match', internalId]);
  return row ? String(row.external_id) : null;
}

async function updateProviderState(matchId: string, patch: Record<string, any>) {
  const keys = Object.keys(patch);
  await getSql().execute(
    `INSERT INTO provider_state (match_id, ${keys.join(',')}) VALUES (?, ${keys.map(() => '?').join(',')})
     ON CONFLICT(match_id) DO UPDATE SET ${keys.map((k) => `${k}=excluded.${k}`).join(',')}`,
    [matchId, ...keys.map((k) => patch[k])]
  );
}

export async function getProviderState(matchId: string) {
  const row = await getSql().one('SELECT * FROM provider_state WHERE match_id=?', matchId) as any;
  return {
    provider: activeProvider?.name ?? 'sportmonks-v3',
    status: row?.provider_status ?? 'ok',
    lastSourceTimestamp: row?.last_source_timestamp ?? null,
    lastUpdatedAt: row?.last_updated_at ?? null,
    lastError: row?.last_error ?? null,
    consecutiveFailures: Number(row?.consecutive_failures ?? 0),
    correctionsApplied: Number(row?.corrections_applied ?? 0),
    duplicatesIgnored: Number(row?.duplicates_ignored ?? 0),
    feedLagMs: Number(row?.feed_lag_ms ?? 0),
  };
}

/**
 * Ingest one external delivery with duplicate detection and score correction.
 * Corrections update the existing ball in place and recompute subsequent
 * running totals — no extra ball/seq is created, so counts never double.
 */
export async function applyExternalDelivery(matchId: string, d: ExternalDelivery): Promise<ProviderAction> {
  const sql = getSql();
  const hash = deliveryFingerprint(d);
  const existing = await sql.one(
    'SELECT * FROM provider_deliveries WHERE match_id=? AND external_delivery_id=?',
    [matchId, d.externalDeliveryId]
  ) as any;

  if (existing) {
    if (String(existing.payload_hash) === hash) {
      await updateProviderState(matchId, {
        last_source_timestamp: d.sourceTimestamp, last_updated_at: Date.now(),
        feed_lag_ms: Math.max(0, Date.now() - d.sourceTimestamp), duplicates_ignored: Number((await getProviderState(matchId)).duplicatesIgnored) + 1,
      });
      return { action: 'duplicate', seq: Number(existing.seq), externalDeliveryId: d.externalDeliveryId };
    }

    // Correction: recompute the ball and its impact in one transaction.
    const seq = Number(existing.seq);
    const beforeRow = await sql.one('SELECT * FROM balls WHERE match_id=? AND seq=?', [matchId, seq]) as any;
    if (!beforeRow) return { action: 'ignored', reason: 'Original ball missing' };
    const classified = classifyDelivery({
      runs: d.runs, batterRuns: d.batterRuns, extraType: d.extraType,
      wicket: d.isWicket, wicketType: d.wicketType,
    });
    const beforeRuns = Number(beforeRow.runs);
    const beforeWickets = Number(beforeRow.is_wicket);
    const deltaRuns = d.runs - beforeRuns;
    const deltaWickets = (d.isWicket ? 1 : 0) - beforeWickets;
    const deltaLegal = (d.isLegal ? 1 : 0) - Number(beforeRow.is_legal);

    await sql.exec('BEGIN IMMEDIATE');
    try {
      await sql.execute(
        `UPDATE balls SET runs=?, batter_runs=?, extra_runs=?, extra_type=?, is_legal=?, is_delivery=?,
         is_wicket=?, wicket_type=?, bowler_wicket=?, bowler_runs=? WHERE match_id=? AND seq=?`,
        [d.runs, classified.batterRuns, classified.extraRuns, classified.extraType,
          d.isLegal ? 1 : 0, d.isDelivery ? 1 : 0, d.isWicket ? 1 : 0, d.wicketType,
          d.bowlerWicket ? 1 : 0, d.bowlerRuns, matchId, seq]
      );
      // Recompute running totals for this innings from seq onward.
      const rows = await sql.many(
        'SELECT * FROM balls WHERE match_id=? AND innings=? AND seq>=? ORDER BY seq ASC',
        [matchId, beforeRow.innings, seq]
      );
      const prev = await sql.one(
        'SELECT runs_after,wickets_after,legal_after FROM balls WHERE match_id=? AND innings=? AND seq<? ORDER BY seq DESC LIMIT 1',
        [matchId, beforeRow.innings, seq]
      ) as any;
      let r = prev ? Number(prev.runs_after) : 0;
      let w = prev ? Number(prev.wickets_after) : 0;
      let l = prev ? Number(prev.legal_after) : 0;
      for (const row of rows) {
        r += Number(row.runs);
        w += Number(row.is_wicket);
        l += Number(row.is_legal);
        await sql.execute('UPDATE balls SET runs_after=?,wickets_after=?,legal_after=? WHERE id=?', [r, w, l, row.id]);
      }
      await sql.execute(
        'UPDATE provider_deliveries SET payload_hash=?, revision=?, source_timestamp=?, applied_at=? WHERE match_id=? AND external_delivery_id=?',
        [hash, d.revision ?? Number(existing.revision) + 1, d.sourceTimestamp, Date.now(), matchId, d.externalDeliveryId]
      );
      await sql.execute(
        `INSERT INTO corrections (id,match_id,seq,external_delivery_id,before_runs,after_runs,before_wickets,after_wickets,reason,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [randomUUID(), matchId, seq, d.externalDeliveryId, beforeRuns, d.runs, beforeWickets,
          d.isWicket ? 1 : 0, `Provider revision ${d.revision ?? '+'}` , Date.now()]
      );
      await sql.exec('COMMIT');
    } catch (err) {
      await sql.exec('ROLLBACK');
      throw err;
    }

    const correctedRow = await sql.one('SELECT * FROM balls WHERE match_id=? AND seq=?', [matchId, seq]);
    const after = correctedRow ? toBallMessage(correctedRow) : null;
    bus.publish(matchId, 'correction', {
      seq, externalDeliveryId: d.externalDeliveryId,
      before: { runs: beforeRuns, wickets: beforeWickets },
      after: { runs: d.runs, wickets: d.isWicket ? 1 : 0 },
      deltaRuns, deltaWickets, deltaLegal,
      reason: `Provider revised delivery ${d.externalDeliveryId}`,
      fromSeq: seq, scoreboard: after?.scoreboard,
    });
    const state = await getProviderState(matchId);
    await updateProviderState(matchId, {
      last_source_timestamp: d.sourceTimestamp, last_updated_at: Date.now(),
      feed_lag_ms: Math.max(0, Date.now() - d.sourceTimestamp),
      corrections_applied: state.correctionsApplied + 1,
    });
    return { action: 'corrected', seq, externalDeliveryId: d.externalDeliveryId, beforeRuns, afterRuns: d.runs };
  }

  const classified = classifyDelivery({
    runs: d.runs, batterRuns: d.batterRuns, extraType: d.extraType,
    wicket: d.isWicket, wicketType: d.wicketType,
  });
  const ball = await insertBall(matchId, {
    cycle: Number((await getMatch(matchId))?.cycle ?? 1),
    innings: d.innings, over: d.over, ballInOver: d.ballInOver,
    batter: d.batter, bowler: d.bowler,
    runs: d.runs, batterRuns: classified.batterRuns, extraRuns: classified.extraRuns,
    extraType: classified.extraType, isLegal: classified.isLegal, isDelivery: classified.isDelivery,
    isWicket: classified.isWicket, wicketType: classified.wicketType,
    bowlerWicket: d.bowlerWicket, bowlerRuns: d.bowlerRuns,
    shot: null, pitch: null,
  });
  await sql.execute(
    `INSERT INTO provider_deliveries (match_id,external_delivery_id,seq,source_timestamp,revision,payload_hash,applied_at)
     VALUES (?,?,?,?,?,?,?)`,
    [matchId, d.externalDeliveryId, ball.seq, d.sourceTimestamp, d.revision ?? 0, hash, Date.now()]
  );
  const state = await getProviderState(matchId);
  await updateProviderState(matchId, {
    provider_status: 'ok', last_source_timestamp: d.sourceTimestamp, last_updated_at: Date.now(),
    last_error: null, consecutive_failures: 0,
    feed_lag_ms: Math.max(0, Date.now() - d.sourceTimestamp),
    duplicates_ignored: state.duplicatesIgnored,
    corrections_applied: state.correctionsApplied,
  });
  return { action: 'inserted', seq: ball.seq, externalDeliveryId: d.externalDeliveryId };
}

/** Poll external provider; handles delay reporting and outages without fabricating balls. */
export async function pollExternalProvider(matchId: string): Promise<{ processed: number; status: string }> {
  const provider = getProvider();
  if (!provider) return { processed: 0, status: 'no-provider' };
  const externalId = await getExternalMatchId(matchId) ?? matchId;
  const state = await getProviderState(matchId);
  try {
    const deliveries = await provider.fetchDeliveries(externalId, state.lastSourceTimestamp ?? undefined);
    let processed = 0;
    for (const d of deliveries) {
      const res = await applyExternalDelivery(matchId, d);
      if (res.action === 'inserted' || res.action === 'corrected') processed++;
    }
    return { processed, status: 'ok' };
  } catch (err) {
    const msg = (err as Error).message;
    const failures = state.consecutiveFailures + 1;
    await updateProviderState(matchId, {
      provider_status: failures >= 2 ? 'outage' : 'degraded',
      last_error: msg, consecutive_failures: failures, last_updated_at: Date.now(),
    });
    console.warn('[provider] outage:', msg);
    return { processed: 0, status: 'outage' };
  }
}
