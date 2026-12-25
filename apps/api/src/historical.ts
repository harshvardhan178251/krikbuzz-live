import fs from 'node:fs';
import { getSql } from './db.js';

/**
 * Optional historical ball-by-ball CSV import (licensed dataset supplied by the
 * operator; NO synthetic data is generated). Expected columns:
 *   match_id, date, innings, over, batter, bowler, runs, batter_runs,
 *   is_wicket, bowler_wicket, is_legal, is_delivery
 * Used to populate historical batter-vs-bowler matchups and ML training CSV.
 */
export type HistoricalRow = {
  match_id: string; date: string; innings: number; over: number;
  batter: string; bowler: string; runs: number; batter_runs: number;
  is_wicket: number; bowler_wicket: number; is_legal: number; is_delivery: number;
};

function parseCsv(text: string): string[][] {
  const lines = text.trim().split(/\r?\n/);
  const header = lines[0].split(',').map((s) => s.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return header.map((_, i) => (cells[i] ?? '').trim());
  });
}

export async function importHistoricalDeliveries(csvPath: string, source = 'licensed-historical-csv') {
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const sql = getSql();
  const matchups = new Map<string, { balls: number; runs: number; dismissals: number }>();
  let imported = 0;

  await sql.exec('BEGIN IMMEDIATE');
  try {
    for (const cells of rows) {
      const [match_id, date, innings, over, batter, bowler, runs, batter_runs, is_wicket, bowler_wicket, is_legal, is_delivery] = cells;
      if (!match_id || !batter || !bowler) continue;
      if (is_delivery === '0') continue;
      const key = `${batter}||${bowler}`;
      const m = matchups.get(key) ?? { balls: 0, runs: 0, dismissals: 0 };
      if (is_legal === '1') m.balls++;
      m.runs += Number(batter_runs ?? runs ?? 0);
      if (is_wicket === '1' && bowler_wicket === '1') m.dismissals++;
      matchups.set(key, m);
      imported++;
    }
    for (const [key, m] of matchups) {
      const [batter, bowler] = key.split('||');
      await sql.execute(
        `INSERT INTO historical_matchups (batter,bowler,balls,runs,dismissals,source,updated_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(batter,bowler) DO UPDATE SET
           balls=balls+excluded.balls, runs=runs+excluded.runs,
           dismissals=dismissals+excluded.dismissals, source=excluded.source, updated_at=excluded.updated_at`,
        [batter, bowler, m.balls, m.runs, m.dismissals, source, Date.now()]
      );
    }
    await sql.exec('COMMIT');
  } catch (err) {
    await sql.exec('ROLLBACK');
    throw err;
  }
  return { rowsProcessed: imported, matchupsUpdated: matchups.size, source, dateRange: rows.length ? [rows[0][1], rows.at(-1)?.[1]] : [] };
}

export async function getHistoricalMatchups(): Promise<Array<{
  batter: string; bowler: string; balls: number; runs: number; dismissals: number;
  strikeRate: number; average: number | null; source: string;
}>> {
  const rows = await getSql().many('SELECT * FROM historical_matchups ORDER BY balls DESC LIMIT 200');
  return rows.map((r: any) => ({
    batter: r.batter, bowler: r.bowler,
    balls: Number(r.balls), runs: Number(r.runs), dismissals: Number(r.dismissals),
    strikeRate: Number(r.balls) > 0 ? Number(((Number(r.runs) / Number(r.balls)) * 100).toFixed(2)) : 0,
    average: Number(r.dismissals) > 0 ? Number((Number(r.runs) / Number(r.dismissals)).toFixed(2)) : null,
    source: r.source,
  }));
}
