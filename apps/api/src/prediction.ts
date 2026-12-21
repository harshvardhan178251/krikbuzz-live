/**
 * Pure prediction-window logic. Kept separate from the database so the
 * boundary cases (especially an exact multiple of six legal balls) can be
 * unit-tested without a server.
 *
 * Definitions (1-indexed overs, legal balls only):
 *  - completedOvers = floor(legalBalls / 6)
 *  - an over is "in progress" when legalBalls % 6 > 0
 *  - startedOver    = the over that has begun and is therefore locked
 *  - openOver       = the next over that has NOT begun; this is the only over
 *                     for which a prediction is accepted
 */
export function predictionWindow(legalBalls: number) {
  const safeBalls = Math.max(0, Math.floor(legalBalls));
  const completedOvers = Math.floor(safeBalls / 6);
  const ballsIntoOver = safeBalls % 6;
  const inProgress = ballsIntoOver > 0;
  const startedOver = inProgress ? completedOvers + 1 : completedOvers;
  const openOver = Math.max(1, completedOvers + (inProgress ? 2 : 1));
  return {
    legalBalls: safeBalls,
    completedOvers,
    ballsIntoOver,
    inProgress,
    startedOver,
    currentOver: inProgress ? startedOver : null,
    openOver,
    locked: inProgress,
  };
}

export type PredictionWindow = ReturnType<typeof predictionWindow>;
