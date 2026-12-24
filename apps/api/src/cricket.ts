/**
 * Pure cricket scoring rules. Kept independent of the database so edge cases
 * (extras, run-outs on no-balls, overthrows, team vs bowler wickets) can be
 * unit-tested directly.
 */

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye' | 'penalty' | 'overthrow' | null;
export type WicketType =
  | 'caught' | 'bowled' | 'lbw' | 'run out' | 'stumped' | 'hit wicket'
  | 'retired out' | 'obstructing the field' | null;

export type DeliverySpec = {
  /** Total team runs off this event. */
  runs: number;
  /** For overthrow: runs credited to the batter (e.g. 4 boundary + 2 overthrow = 6 total). */
  batterRuns?: number;
  extraType?: ExtraType;
  wicket?: boolean;
  wicketType?: WicketType;
};

export type ClassifiedDelivery = {
  runs: number;             // total team runs
  batterRuns: number;       // runs credited to the striker
  extraRuns: number;        // runs - batterRuns
  extraType: ExtraType;
  isLegal: boolean;         // counts toward the over's six legal balls
  isDelivery: boolean;      // false for penalty runs (not a ball)
  isWicket: boolean;        // team wicket
  wicketType: WicketType;
  bowlerWicket: boolean;    // wicket credited to the bowler's figures
  bowlerRuns: number;       // runs charged to the bowler's figures
};

const NON_BOWLER_WICKETS = new Set(['run out', 'retired out', 'obstructing the field']);

export function classifyDelivery(spec: DeliverySpec): ClassifiedDelivery {
  const runs = Math.max(0, Math.floor(spec.runs));
  const extraType = spec.extraType ?? null;
  const isWicket = !!spec.wicket;
  const wicketType = (spec.wicketType ?? null) as WicketType;

  let isLegal = true;
  let isDelivery = true;
  let batterRuns = runs;
  let extraRuns = 0;
  let bowlerRuns = runs;

  switch (extraType) {
    case 'penalty':
      // Penalty runs are not a delivery at all and are never charged to a bowler.
      isDelivery = false;
      isLegal = false;
      batterRuns = 0;
      extraRuns = runs;
      bowlerRuns = 0;
      break;
    case 'wide':
      isLegal = false;
      batterRuns = 0;
      extraRuns = runs;
      bowlerRuns = runs; // wides are charged to the bowler
      break;
    case 'noball':
      // Total runs = 1 no-ball penalty + runs off the bat.
      isLegal = false;
      batterRuns = Math.max(0, Math.min(runs - 1, spec.batterRuns ?? runs - 1));
      extraRuns = runs - batterRuns;
      bowlerRuns = runs; // no-ball and runs off the bat charged to bowler
      break;
    case 'bye':
    case 'legbye':
      // Legal delivery; runs are extras and NOT charged to the bowler.
      batterRuns = 0;
      extraRuns = runs;
      bowlerRuns = 0;
      break;
    case 'overthrow':
      batterRuns = Math.max(0, Math.min(runs, spec.batterRuns ?? runs));
      extraRuns = runs - batterRuns;
      // Overthrows are charged to the fielder, not the bowler.
      bowlerRuns = batterRuns;
      break;
    default:
      batterRuns = runs;
      extraRuns = 0;
      bowlerRuns = runs;
  }

  // On a no-ball the striker cannot be dismissed except run out / retired out.
  const dismissalAllowed = extraType !== 'noball' || wicketType === 'run out' || wicketType === 'retired out';
  const effectiveWicket = isWicket && isDelivery && dismissalAllowed;
  const bowlerWicket = effectiveWicket
    && !NON_BOWLER_WICKETS.has(wicketType ?? '')
    && extraType !== 'penalty';

  return {
    runs, batterRuns, extraRuns, extraType,
    isLegal, isDelivery,
    isWicket: effectiveWicket, wicketType: effectiveWicket ? wicketType : null,
    bowlerWicket, bowlerRuns,
  };
}

/** Generate wagon-wheel and pitch-map coordinates for a delivery. */
export function generateCoordinates(spec: ClassifiedDelivery) {
  if (!spec.isDelivery) return { shot: null, pitch: null };
  const pitch = {
    x: Math.round((Math.random() - 0.5) * 44),   // line/length across the pitch
    y: Math.round((Math.random() - 0.5) * 90),   // full to short of a length
  };
  if (!spec.isLegal && (spec.extraType === 'wide' || spec.extraType === 'noball')) {
    return { shot: null, pitch };
  }
  const angle = Math.random() * Math.PI * 2;
  const radius = spec.batterRuns === 6 ? 92 + Math.random() * 8
    : spec.batterRuns === 4 ? 72 + Math.random() * 18
    : spec.batterRuns >= 1 ? 22 + Math.random() * 38
    : Math.random() * 10;
  return {
    shot: { x: Math.round(Math.cos(angle) * radius), y: Math.round(Math.sin(angle) * radius) },
    pitch,
  };
}

/** Which team is batting in a given innings of the demo match. */
export function inningsTeams(teamA: string, teamB: string, innings: number) {
  return innings % 2 === 1
    ? { batting: teamA, bowling: teamB }
    : { batting: teamB, bowling: teamA };
}

export function matchResult(innings: number, target: number | null, runs: number, wickets: number,
  teamA: string, teamB: string, maxOversLegalBalls: number, legalBalls: number) {
  if (innings === 1) return null;
  const { batting, bowling } = inningsTeams(teamA, teamB, innings);
  if (runs >= (target ?? Infinity)) {
    return `${batting} won by ${10 - wickets} wicket${10 - wickets === 1 ? '' : 's'}`;
  }
  if (wickets >= 10) {
    const margin = (target ?? 0) - 1 - runs;
    return margin === 0 ? 'Match tied' : `${bowling} won by ${margin} run${margin === 1 ? '' : 's'}`;
  }
  if (legalBalls >= maxOversLegalBalls) {
    const margin = (target ?? 0) - 1 - runs;
    return margin === 0 ? 'Match tied' : `${bowling} won by ${margin} run${margin === 1 ? '' : 's'}`;
  }
  return null;
}
