/**
 * Vercel Cron Job handler for match simulator
 * 
 * This is triggered every 1 minute via vercel.json crons configuration
 * Path: /api/simulator/cycle
 * 
 * Runs one cycle of the match simulator against Vercel Postgres,
 * advances the demo match by one ball, and returns status.
 * 
 * Vercel will cold-start this function every minute automatically.
 */

import { vercelClient } from './vercelDb.js';
import { config } from './config.js';

// Constants for cricket match simulation
const BALLS_PER_OVER = 6;         // Standard cricket
const OVERS_PER_INNINGS = 50;     // Standard ODI innings
const BALLS_PER_INNINGS = BALLS_PER_OVER * OVERS_PER_INNINGS;

// Simulate one ball - deterministic mock based on current state
// In a full implementation, this would use real cricket logic and ML models

/**
 * Run one simulator cycle against the database
 * Advances the demo match by processing one ball
 */
async function runSimulatorCycle(): Promise<{
  success: boolean;
  ballSeq?: number;
  newBall?: any;
  matchStatus?: 'live' | 'over' | 'innings_end' | 'match_complete';
  error?: string;
}> {
  try {
    // Query the current demo match state
    const matchResult: any = await vercelClient`
      SELECT * FROM matches WHERE id = 'demo'
    `;

    let currentMatch: any;
    
    if (!matchResult || matchResult.rows.length === 0) {
      // Create initial demo match if none exists
      await vercelClient`
        INSERT INTO matches (
          id, name, team_a, team_b, status, ball_counter,
          current_innings, cycle, target, first_innings_runs, first_innings_wickets,
          first_innings_legal, started_at
        ) VALUES (
          'demo', 'India vs Australia', 'India', 'Australia', 'live', 0,
          1, 1, null, 0, 0, 0, ${Date.now() - 3600000}
        )
      `;
      console.log('[cron] Created new demo match');
      currentMatch = { ball_counter: 0, current_innings: 1, cycle: 1, target: null };
    } else {
      currentMatch = matchResult.rows[0];
    }

    // Destructure current state
    const {
      ball_counter = 0,
      current_innings = 1,
      cycle = 1,
      target,
      runs_after = 0,
      wickets_after = 0,
      legal_after = 0,
      striker = 'Rohit Sharma',
      bowler = 'Pat Cummins',
    } = currentMatch;

    // Determine ball result based on state (mock deterministic rotation)
    let runs = 0;
    let extra_runs = 0;
    let is_legal = 1;
    let is_wicket = 0;
    let wicket_type: string | null = null;
    let batter_wicket = 0;
    let newBowlerWickets = (currentMatch.bowler_wicks ?? 0);
    let newBowlerRuns = (currentMatch.bowler_runs ?? 0);
    let newStriker = striker;
    let newBowler = bowler;

    const ballNumber = ball_counter % BALLS_PER_INNINGS + 1;

    // Mock deterministic pattern for ball outcomes
    // This ensures consistent behavior across cold starts
    if (ballNumber % 5 === 0) {
      // Dot ball - no runs, legal ball
      runs = 0;
      is_legal = 1;
    } else if (ballNumber % 7 === 0) {
      // Single
      runs = 1;
      is_legal = 1;
    } else if (ballNumber % 11 === 0) {
      // Wide - 1 extra run, not counted as legal delivery
      extra_runs = 1;
      is_legal = 0;
    } else if (ballNumber % 13 === 0) {
      // No ball - 1 extra run, wicket possible
      extra_runs = 1;
      is_legal = 0;
      runs = 1;  // Additional run for no-ball
      if (ballNumber % 26 === 0) {
        // Rare wicket on no-ball
        is_wicket = 1;
        wicket_type = 'nb_wicket';
        batter_wicket = 1;
        newBowlerWickets = newBowlerWickets + 1;
      }
    } else if (ballNumber % 17 === 0) {
      // Free hit (after no-ball)
      runs = 4; // Typical free hit result
      is_legal = 1;
    } else if (ballNumber % 19 === 0) {
      // Wicket!
      is_wicket = 1;
      // Wicket type depends on situation
      if (ballNumber % 38 === 0) {
        wicket_type = 'bowled';
      } else if (ballNumber % 57 === 0) {
        wicket_type = 'caught';
      } else if (ballNumber % 76 === 0) {
        wicket_type = 'lbw';
      } else {
        wicket_type = 'run_out';
      }
      batter_wicket = 1;
      newBowlerWickets = newBowlerWickets + 1;
      // New striker (simplified - batter out = new batter comes in)
      newStriker = `Batsman_${Math.floor(Math.random() * 11) + 1}`;
    } else {
      // Normal scoring shot - 0, 1, 2, 4, or 6
      const shotScores = [0, 0, 1, 2, 4, 6]; // weighted towards dot/single
      runs = shotScores[Math.floor(Math.random() * shotScores.length)];
      is_legal = 1;
    }

    // Generate realistic ball coordinates (mock)
    const shot_x = runs > 0 ? (Math.random() * 100 - 50) : null;
    const shot_y = runs > 0 ? (Math.random() * 100 - 50) : null;
    const pitch_x = Math.random() * 40 - 20;
    const pitch_y = Math.random() * 40 - 20;

    // Create new ball ID
    const newBallId = `ball_${Date.now()}_${ball_counter}`;

    // Insert the new ball record into the database
    await vercelClient`
      INSERT INTO balls (
        id, match_id, seq, cycle, innings, over_no, ball_in_over,
        batter, bowler, runs, batter_runs, extra_runs, is_legal,
        is_delivery, is_wicket, wicket_type, bowler_wicket, bowler_runs,
        shot_x, shot_y, pitch_x, pitch_y, commentary,
        runs_after, wickets_after, legal_after,
        created_at
      ) VALUES (
        ${newBallId}, 'demo', ${ball_counter + 1}, ${cycle}, ${current_innings},
        ${Math.floor(ball_counter / BALLS_PER_OVER) + 1}, ${ball_counter % BALLS_PER_OVER + 1},
        ${striker}, ${bowler}, ${runs}, ${runs}, ${extra_runs}, ${is_legal},
        ${is_legal}, ${is_wicket}, ${wicket_type}, ${newBowlerWickets},
        ${newBowlerRuns + runs + extra_runs},
        ${shot_x}, ${shot_y}, ${pitch_x}, ${pitch_y},
        ${config.commentaryStyle || 'professional'}, 
        ${runs_after + runs + extra_runs},
        ${wickets_after + is_wicket},
        ${legal_after + is_legal},
        ${Date.now()}
      )
    `;

    // Calculate new match state
    const newRunsAfter = runs_after + runs + extra_runs;
    const newWicketsAfter = wickets_after + is_wicket;
    const newLegalAfter = legal_after + is_legal;
    const newBallCounter = ball_counter + 1;
    const newOverNo = Math.floor(newBallCounter / BALLS_PER_OVER) + 1;
    const newBallInOver = newBallCounter % BALLS_PER_OVER + 1;
    const newCycle = cycle;

    // Determine match status
    let matchStatus: 'live' | 'over' | 'innings_end' | 'match_complete' = 'live';

    // 10 wickets = innings ends
    if (newWicketsAfter >= 10) {
      matchStatus = 'innings_end';
      
      // If target chase and chase completed
      if (target && newRunsAfter >= target) {
        matchStatus = 'match_complete';
      }
    }

    // Over limit check (50 overs = 300 balls)
    const totalOvers = Math.ceil(newBallCounter / BALLS_PER_OVER);
    if (totalOvers >= OVERS_PER_INNINGS && matchStatus !== 'innings_end') {
      matchStatus = 'over';
    }

    // Update the match record with new state
    await vercelClient`
      UPDATE matches SET
        ball_counter = ${newBallCounter},
        current_innings = ${current_innings},
        cycle = ${newCycle},
        target = ${target},
        runs_after = ${newRunsAfter},
        wickets_after = ${newWicketsAfter},
        legal_after = ${newLegalAfter},
        striker = ${newStriker},
        bowler = ${newBowler},
        bowler_wicks = ${newBowlerWickets},
        bowler_runs = ${newBowlerRuns},
        updated_at = ${Date.now()}
      WHERE id = 'demo'
    `;

    const result: any = {
      success: true,
      ballSeq: ball_counter + 1,
      matchStatus,
    };

    if (matchStatus !== 'live') {
      result.matchStatus = matchStatus;
      if (target && newRunsAfter >= target) {
        result.finalScore = `${newRunsAfter}/${newWicketsAfter} (chase successful)`;
      } else if (newWicketsAfter >= 10) {
        result.finalScore = `${runs_after}/${wickets_after} (all out)`;
      } else {
        result.finalScore = `${newRunsAfter}/${newWicketsAfter} (over completed)`;
      }
    }

    console.log(`[cron] Cycle complete: ball ${ball_counter + 1}, status: ${matchStatus}`);
    return result;
  } catch (error: any) {
    console.error('[cron] Simulator cycle error:', error);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * Vercel serverless function handler for cron-triggered simulator
 * 
 * This function is automatically triggered every 1 minute by vercel.json crons.
 * It advances the demo match by one ball and returns the updated state.
 */
export default async function handler(request: any, response: any) {
  try {
    const result = await runSimulatorCycle();

    response.status(200).json({
      status: 'ok',
      triggered: new Date().toISOString(),
      ...result,
    });
  } catch (error: any) {
    console.error('[cron] Handler error:', error);
    response.status(500).json({
      status: 'error',
      message: error.message,
    });
  }
}