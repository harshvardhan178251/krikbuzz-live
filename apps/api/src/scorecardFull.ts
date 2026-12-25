import type { BallMessage } from './contracts.js';
import { inningsTeams } from './cricket.js';
import { phaseOf, type Phase } from './intelligence.js';

function oversStr(legal: number) { return `${Math.floor(legal / 6)}.${legal % 6}`; }
function rr(runs: number, legal: number) { return legal > 0 ? Number((runs / (legal / 6)).toFixed(2)) : 0; }

export function fullScorecard(
  balls: BallMessage[], cycle: number, maxBalls: number, teamA: string, teamB: string
) {
  const inningsList = [1, 2].map((innings) => {
    const all = balls.filter((b) => b.cycle === cycle && b.innings === innings);
    const deliveries = all.filter((b) => b.isDelivery);
    const { batting, bowling } = inningsTeams(teamA, teamB, innings);
    const last = all.at(-1);
    const totalRuns = last?.scoreboard.runs ?? 0;
    const totalWickets = last?.scoreboard.wickets ?? 0;
    const legalBalls = last?.scoreboard.legalBalls ?? 0;

    const batters = new Map<string, {
      runs: number; balls: number; fours: number; sixes: number; dismissal: string | null;
      phases: Record<Phase, { runs: number; balls: number }>;
    }>();
    const bowlers = new Map<string, {
      runs: number; legalBalls: number; wickets: number; dots: number; wides: number;
      overRuns: Map<number, number>;
    }>();
    const extrasBreakdown = { wides: 0, noballs: 0, byes: 0, legbyes: 0, penalty: 0, overthrow: 0, total: 0 };
    const fallOfWickets: any[] = [];
    const overByOver: any[] = [];
    const partnerships: any[] = [];
    let partnershipRuns = 0;
    let partnershipBalls = 0;
    let partnershipStart = 0;

    for (const b of deliveries) {
      const phase = phaseOf(b.over, maxBalls);
      const bt = batters.get(b.batter) ?? {
        runs: 0, balls: 0, fours: 0, sixes: 0, dismissal: null,
        phases: { powerplay: { runs: 0, balls: 0 }, middle: { runs: 0, balls: 0 }, death: { runs: 0, balls: 0 } },
      };
      bt.runs += b.batterRuns;
      if (b.isLegal) bt.balls++;
      if (b.batterRuns === 4) bt.fours++;
      if (b.batterRuns === 6) bt.sixes++;
      bt.phases[phase].runs += b.batterRuns;
      if (b.isLegal) bt.phases[phase].balls++;
      if (b.isWicket) bt.dismissal = `${b.wicketType ?? 'out'} b ${b.bowler}`;
      batters.set(b.batter, bt);

      const bw = bowlers.get(b.bowler) ?? { runs: 0, legalBalls: 0, wickets: 0, dots: 0, wides: 0, overRuns: new Map() };
      bw.runs += b.bowlerRuns;
      if (b.isLegal) bw.legalBalls++;
      if (b.isWicket && b.bowlerWicket) bw.wickets++;
      if (b.isLegal && b.runs === 0) bw.dots++;
      if (b.extraType === 'wide') bw.wides++;
      bw.overRuns.set(b.over, (bw.overRuns.get(b.over) ?? 0) + b.bowlerRuns);
      bowlers.set(b.bowler, bw);

      if (b.extraType && b.extraType in extrasBreakdown) {
        (extrasBreakdown as any)[b.extraType] += b.extraRuns;
        extrasBreakdown.total += b.extraRuns;
      }

      partnershipRuns += b.runs;
      if (b.isLegal) partnershipBalls++;
      if (b.isWicket) {
        fallOfWickets.push({
          wicket: fallOfWickets.length + 1, score: b.scoreboard.runs,
          over: oversStr(b.scoreboard.legalBalls), batter: b.batter,
          wicketType: b.wicketType, bowler: b.bowler,
        });
        partnerships.push({ runs: partnershipRuns, balls: partnershipBalls, fromOver: partnershipStart, toOver: b.over });
        partnershipRuns = 0; partnershipBalls = 0; partnershipStart = b.over;
      }
    }
    if (partnershipRuns || partnershipBalls) {
      partnerships.push({ runs: partnershipRuns, balls: partnershipBalls, fromOver: partnershipStart, toOver: maxBalls / 6 });
    }

    // Over-by-over summary.
    const byOver = new Map<number, { runs: number; wickets: number; dots: number; scoreAfter: number }>();
    for (const b of all) {
      const o = byOver.get(b.over) ?? { runs: 0, wickets: 0, dots: 0, scoreAfter: 0 };
      o.runs += b.runs;
      if (b.isWicket) o.wickets++;
      if (b.isLegal && b.runs === 0) o.dots++;
      o.scoreAfter = b.scoreboard.runs;
      byOver.set(b.over, o);
    }
    for (const [over, o] of [...byOver.entries()].sort((a, b) => a[0] - b[0])) {
      overByOver.push({ over, ...o });
    }

    return {
      innings, batting, bowling,
      total: { runs: totalRuns, wickets: totalWickets, legalBalls, overs: oversStr(legalBalls), runRate: rr(totalRuns, legalBalls) },
      battingCard: [...batters.entries()].map(([batter, v]) => ({
        batter, runs: v.runs, balls: v.balls, fours: v.fours, sixes: v.sixes,
        strikeRate: v.balls > 0 ? Number(((v.runs / v.balls) * 100).toFixed(2)) : 0,
        dismissal: v.dismissal || 'not out',
        phaseSplits: v.phases,
      })),
      bowlingCard: [...bowlers.entries()].map(([bowler, v]) => ({
        bowler, overs: oversStr(v.legalBalls), maidens: [...v.overRuns.entries()].filter(([, r]) => r === 0).length,
        runs: v.runs, wickets: v.wickets, economy: rr(v.runs, v.legalBalls), dots: v.dots, wides: v.wides,
      })),
      extrasBreakdown, fallOfWickets, partnerships, overByOver,
    };
  }).filter((i) => i.total.legalBalls > 0 || i.total.runs > 0);

  return {
    innings: inningsList,
    inningsComparison: inningsList.length === 2 ? {
      first: inningsList[0].total, second: inningsList[1].total,
      margin: inningsList[1].total.runs - inningsList[0].total.runs,
    } : null,
  };
}

/** Compare two players using stored, phase-split and impact metrics. */
export function comparePlayers(impact: Array<any>, matchups: any[], playerA: string, playerB: string) {
  const find = (name: string) => impact.find((p) => p.name.toLowerCase() === name.toLowerCase());
  const a = find(playerA), b = find(playerB);
  if (!a || !b) return null;
  const pairMatchup = matchups.find((m) =>
    (m.batter === a.name && m.bowler === b.name) || (m.batter === b.name && m.bowler === a.name));
  return {
    players: [a, b],
    comparison: {
      impact: [a.impact, b.impact],
      runs: [a.runs, b.runs],
      strikeRate: [a.strikeRate, b.strikeRate],
      economy: [a.economy, b.economy],
      aboveExpected: [a.aboveExpected ?? 0, b.aboveExpected ?? 0],
      boundaryPercent: [a.role === 'batter' ? a.phaseSplits : null, b.role === 'batter' ? b.phaseSplits : null],
      recentForm: [a.recentForm, b.recentForm],
      headToHead: pairMatchup ?? null,
    },
  };
}
