import type { CricketDataProvider, ExternalDelivery, ExternalMatch } from './base.js';
import type { ExtraType, WicketType } from '../cricket.js';

/**
 * Sportmonks Cricket API v3 adapter.
 * Base URL: https://api.sportmonks.com/v3/cricket
 * Auth: api_token query parameter (SPORTMONKS_API_KEY).
 *
 * Mapping contract (Sportmonks ball-by-ball/commentary payload):
 *   match:     { id, name, starting_at, status, home_team:{name}, away_team:{name} }
 *   delivery:  { id, match_id, innings, over, ball, batter, bowler, runs,
 *                batter_runs, extra_runs, extra_type, is_legal, is_wicket,
 *                wicket_type, bowler_wicket, bowler_runs, updated_at, revision, revision_of }
 * Fields not provided by a given plan are defaulted safely (never invented).
 */
export function mapSportmonksMatch(raw: any): ExternalMatch | null {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  return {
    externalId: String(raw.id),
    name: String(raw.name ?? `${raw.home_team?.name ?? 'Team A'} vs ${raw.away_team?.name ?? 'Team B'}`),
    teamA: String(raw.home_team?.name ?? raw.team_a ?? 'Team A'),
    teamB: String(raw.away_team?.name ?? raw.team_b ?? 'Team B'),
    status: String(raw.status ?? 'live'),
    startTime: raw.starting_at ? Date.parse(raw.starting_at) : Date.now(),
  };
}

const EXTRA_TYPES = new Set<ExtraType>(['wide', 'noball', 'bye', 'legbye', 'penalty', 'overthrow']);
const WICKET_TYPES = new Set<WicketType>([
  'caught', 'bowled', 'lbw', 'run out', 'stumped', 'hit wicket', 'retired out', 'obstructing the field',
]);

export function mapSportmonksDelivery(raw: any): ExternalDelivery | null {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  const runs = Number(raw.runs ?? 0);
  if (!Number.isFinite(runs)) return null;
  const extraType = EXTRA_TYPES.has(raw.extra_type) ? raw.extra_type as ExtraType : null;
  const wicketType = WICKET_TYPES.has(raw.wicket_type) ? raw.wicket_type as WicketType : null;
  const batterRuns = Number(raw.batter_runs ?? (extraType ? 0 : runs));
  return {
    externalDeliveryId: String(raw.id),
    externalMatchId: String(raw.match_id ?? raw.fixture_id ?? ''),
    innings: Number(raw.innings ?? 1),
    over: Number(raw.over ?? 1),
    ballInOver: Number(raw.ball ?? 1),
    batter: String(raw.batter ?? 'Unknown batter'),
    bowler: String(raw.bowler ?? 'Unknown bowler'),
    runs,
    batterRuns,
    extraRuns: Number(raw.extra_runs ?? Math.max(0, runs - batterRuns)),
    extraType,
    isLegal: raw.is_legal === undefined ? !['wide', 'noball', 'penalty'].includes(extraType ?? '') : !!raw.is_legal,
    isDelivery: raw.is_delivery === undefined ? extraType !== 'penalty' : !!raw.is_delivery,
    isWicket: !!raw.is_wicket,
    wicketType,
    bowlerWicket: raw.bowler_wicket === undefined
      ? (!!raw.is_wicket && !['run out', 'retired out', 'obstructing the field'].includes(wicketType ?? ''))
      : !!raw.bowler_wicket,
    bowlerRuns: Number(raw.bowler_runs ?? (['wide', 'noball'].includes(extraType ?? '') ? runs : batterRuns)),
    sourceTimestamp: typeof raw.updated_at === 'number' ? raw.updated_at
      : raw.updated_at ? Date.parse(raw.updated_at) : Date.now(),
    revision: raw.revision === undefined ? 0 : Number(raw.revision),
    revisionOf: raw.revision_of ? String(raw.revision_of) : undefined,
  };
}

export class SportmonksProvider implements CricketDataProvider {
  readonly name = 'sportmonks-v3';
  private baseUrl: string;
  private apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
  }

  private async get(path: string): Promise<any> {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${this.baseUrl}${path}${sep}api_token=${encodeURIComponent(this.apiKey)}`;
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Sportmonks HTTP ${res.status}`);
    return res.json();
  }

  async fetchMatches(): Promise<ExternalMatch[]> {
    const json = await this.get('/matches');
    return (Array.isArray(json?.data) ? json.data : [])
      .map(mapSportmonksMatch)
      .filter((m: ExternalMatch | null): m is ExternalMatch => m !== null);
  }

  async fetchDeliveries(externalMatchId: string, sinceTimestamp?: number): Promise<ExternalDelivery[]> {
    const path = `/matches/${encodeURIComponent(externalMatchId)}/commentary` +
      (sinceTimestamp ? `?after=${Math.floor(sinceTimestamp / 1000)}` : '');
    const json = await this.get(path);
    return (Array.isArray(json?.data) ? json.data : [])
      .map(mapSportmonksDelivery)
      .filter((d: ExternalDelivery | null): d is ExternalDelivery => d !== null)
      .sort((a: ExternalDelivery, b: ExternalDelivery) => a.sourceTimestamp - b.sourceTimestamp);
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.get('/matches?per_page=1');
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }
}
