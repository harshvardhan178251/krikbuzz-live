import type { Facts } from './db.js';
import type { IntelligenceSnapshot } from './intelligenceService.js';

export type AnalystToolResult = {
  tool: string;
  answer: string;
  hypothetical: boolean;
};

/**
 * Structured, SQL/intelligence-backed tool router for the Match Analyst.
 * Every answer is assembled from stored facts or derived model outputs —
 * hypothetical scenarios are explicitly labelled as model-based.
 */
export function runAnalystTool(question: string, facts: Facts, intel: IntelligenceSnapshot | null): AnalystToolResult | null {
  const q = question.toLowerCase();
  const s = facts.score;
  const d = intel?.derived;
  const out = (tool: string, answer: string, hypothetical = false): AnalystToolResult => ({ tool, answer, hypothetical });

  if (/what if|loses? two wickets|lose 2 wickets|scenario|hypothetical/.test(q) && d?.scenario) {
    const sc = d.scenario.twoWicketsLost;
    return out('scenario_model',
      `[Model-based scenario, not a match fact] With two extra wickets lost, ${facts.match.teamA}'s win probability would be ${sc.teamA}% and ${facts.match.teamB}'s ${sc.teamB}%.`, true);
  }
  if (/win probability|chance of winning|who will win|winning chance/.test(q) && d?.winProbability) {
    const wp = d.winProbability;
    return out('ml_inference', `${facts.match.teamA} ${wp.teamA}% · ${facts.match.teamB} ${wp.teamB}% (${wp.model}).`);
  }
  if (/required run rate|needed run rate|runs needed|runs required|target/.test(q)) {
    if (d?.requiredRunRate !== undefined && d?.requiredRunRate !== null) {
      return out('match_state', `They need ${d.requiredRuns} runs from ${d.ballsRemaining} balls — a required run rate of ${d.requiredRunRate}.`);
    }
    return out('no_data', "I don't have that data for this match.");
  }
  if (/historical|past matches|head.to.head record/.test(q)) {
    const h = intel?.matchups?.find((m) => m.source === 'historical' && m.historical);
    return h?.historical
      ? out('historical_stats', `Historical record for ${h.batter} vs ${h.bowler}: ${h.historical.runs} runs in ${h.historical.balls} balls, ${h.historical.dismissals} dismissals, strike rate ${h.historical.strikeRate} (${h.historical.source}).`)
      : out('no_data', "I don't have that data for this match.");
  }
  if (/compare (player|\w+) and|player comparison|versus .*player/.test(q) && intel?.playerImpact?.length) {
    const names = (intel.playerImpact ?? []).map((p) => p.name);
    const found = names.filter((n) => q.includes(n.toLowerCase()));
    if (found.length >= 2) {
      const [a, b] = found.map((n) => intel.playerImpact.find((p) => p.name === n)!);
      return out('player_comparison', `${a.name}: impact ${a.impact}, ${a.runs} runs, SR ${a.strikeRate}, ${a.aboveExpected >= 0 ? '+' : ''}${a.aboveExpected} vs expected. ${b.name}: impact ${b.impact}, ${b.runs} runs, SR ${b.strikeRate}, ${b.aboveExpected >= 0 ? '+' : ''}${b.aboveExpected} vs expected.`);
    }
  }
  if (/match situation|explain the state|what.*happening|how is the match/.test(q) && d?.features) {
    const f = d.features;
    return out('match_situation',
      `${facts.match.teamA} ${facts.score.runs}/${facts.score.wickets} in ${facts.score.overs} overs (RRR ${d.requiredRunRate ?? 'n/a'}). ` +
      `Pressure index ${f.pressureIndex}, ${f.wicketsRemaining} wickets and ${f.ballsRemaining} balls left; ` +
      `win probability ${d.winProbability.teamA}/${d.winProbability.teamB}, momentum ${d.momentum.label}.`);
  }
  if (/compare.*team|team.*comparison|both teams/.test(q)) {
    const bat = facts.topScorers.slice(0, 3).map((p) => `${p.batter} ${p.runs}`).join(', ');
    const bowl = facts.bowlers.slice(0, 3).map((b) => `${b.bowler} ${b.wickets} wickets`).join(', ');
    return out('team_stats', `${facts.match.teamA} top batting: ${bat || 'none yet'}. Leading bowling: ${bowl || 'none yet'}.`);
  }
  if (/decisive over|turned the match|turning point|critical moment|changed the match/.test(q)) {
    const top = intel?.criticalMoments?.[0];
    return top
      ? out('momentum_analysis', `${top.text} This was the biggest recorded shift (${top.impact} probability points).`)
      : out('momentum_analysis', 'No decisive turning points have been detected in the stored deliveries yet.');
  }
  if (/why.*momentum|losing momentum|dominat/.test(q) && d?.momentum) {
    const w = d.features?.recent12Wickets ?? 0;
    return out('statistical_explanation',
      `Momentum is ${d.momentum.label} (score ${d.momentum.score}): recent run rate ${d.momentum.recentRunRate} vs ${d.currentRunRate} overall, with ${w} wickets in the last 12 deliveries.`);
  }
  if (/matchup|versus|vs\b.*bowler|against .*bowler/.test(q) && intel?.matchups?.length) {
    const m = intel.matchups.find((x) => q.includes(x.batter.toLowerCase()) && q.includes(x.bowler.toLowerCase())) ?? intel.matchups[0];
    return out('batter_bowler_matchup',
      `${m.batter} vs ${m.bowler}: ${m.runs} runs from ${m.balls} balls, ${m.dismissals} dismissal${m.dismissals === 1 ? '' : 's'}, strike rate ${m.strikeRate} (sample: ${m.sampleSize}).`);
  }
  if (/player impact|impact score|most valuable|mvp/.test(q) && intel?.playerImpact?.length) {
    const p = intel.playerImpact[0];
    return out('player_impact',
      `${p.name} leads the context-aware impact ranking at ${p.impact}${p.role === 'batter' ? ` (${p.runs} runs, SR ${p.strikeRate})` : ` (${p.wickets} wickets, economy ${p.economy})`}.`);
  }
  if (/economy|economical|best bowler/.test(q) && d?.bowlers?.length) {
    const best = [...d.bowlers].sort((a: any, b: any) => a.economy - b.economy)[0];
    return out('sql_bowler_stats', `${best.bowler} has the best economy at ${best.economy} runs per over, with ${best.wickets} wickets.`);
  }
  if (/strike rate|performing better|compare/.test(q) && d?.batters?.length) {
    const best = [...d.batters].sort((a: any, b: any) => b.strikeRate - a.strikeRate)[0];
    return out('sql_batter_stats', `${best.batter} has the highest strike rate among batters at ${best.strikeRate}, with ${best.runs} runs.`);
  }
  if (/momentum/.test(q) && d?.momentum) {
    return out('momentum_analysis', `Momentum is ${d.momentum.label} (score ${d.momentum.score}, recent run rate ${d.momentum.recentRunRate}).`);
  }
  if (/top scorer|highest score|most runs|leading run|top run/.test(q)) {
    const top = facts.topScorers[0];
    return top ? out('sql_player_aggregation', `The top scorer is ${top.batter} with ${top.runs} runs from ${top.ballsFaced} balls.`) : null;
  }
  if (/run rate|\brr\b|rate of scoring/.test(q)) {
    return out('scorecard', `The current run rate is ${s.runRate}.`);
  }
  if (/wicket|how many out|dismiss/.test(q)) {
    return out('scorecard', `${s.wickets} wicket${s.wickets === 1 ? '' : 's'} have fallen so far.`);
  }
  if (/how many run|what.*score|current score|total run|\bruns\b/.test(q)) {
    return out('scorecard', `The score is ${s.runs} for ${s.wickets} after ${s.overs} overs.`);
  }
  if (/how many over|overs bowled|how far along/.test(q)) {
    return out('scorecard', `${s.overs} overs have been bowled.`);
  }
  if (/\bsix/.test(q)) return out('scorecard', `There have been ${facts.boundaries.sixes} sixes so far.`);
  if (/\bfour/.test(q)) return out('scorecard', `There have been ${facts.boundaries.fours} fours so far.`);
  if (/extra|wide|no.?ball/.test(q)) return out('scorecard', `${facts.extras} extra runs have been conceded.`);
  if (/last ball|previous ball|latest ball/.test(q)) {
    const last = facts.recentBalls.at(-1);
    return last ? out('scorecard', `The last ball went for ${last.runs} run${last.runs === 1 ? '' : 's'}${last.isWicket ? ' and a wicket' : ''}.`) : null;
  }
  if (/who.*bowl|bowler/.test(q)) {
    const top = facts.bowlers[0];
    return top ? out('sql_bowler_stats', `${top.bowler} has taken ${top.wickets} wicket${top.wickets === 1 ? '' : 's'} while conceding ${top.runsConceded} runs.`) : null;
  }
  if (/who.*bat|batter|batting/.test(q)) {
    const top = facts.topScorers[0];
    return top ? out('sql_batter_stats', `${top.batter} is the leading batter with ${top.runs} runs.`) : null;
  }
  if (/team|who.*playing|match between/.test(q)) {
    return out('match_info', `This is ${facts.match.teamA} versus ${facts.match.teamB}.`);
  }
  return null;
}
