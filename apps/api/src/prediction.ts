/**
 * Pure prediction-window logic. Kept separate from the database so boundary
 * cases can be unit-tested without a server.
 *
 * Key rule: an over LOCKS on its FIRST DELIVERY — including a wide or no-ball.
 * Legal balls still determine over boundaries and completed overs.
 *
 *  - legalBalls            = count of legal deliveries this innings
 *  - activeOver            = floor(legalBalls / 6) + 1
 *  - deliveriesInActiveOver = ALL deliveries (legal + extras) in activeOver
 *  - started               = deliveriesInActiveOver > 0
 *  - openOver              = the only over accepting predictions
 */
export function predictionWindow(legalBalls: number, deliveriesInActiveOver = 0) {
  const safeBalls = Math.max(0, Math.floor(legalBalls));
  const safeDeliveries = Math.max(0, Math.floor(deliveriesInActiveOver));
  const completedOvers = Math.floor(safeBalls / 6);
  const ballsIntoOver = safeBalls % 6;
  const activeOver = completedOvers + 1;
  const started = safeDeliveries > 0;
  const startedOver = started ? activeOver : Math.max(0, activeOver - 1);
  const openOver = started ? activeOver + 1 : activeOver;
  return {
    legalBalls: safeBalls,
    completedOvers,
    ballsIntoOver,
    deliveriesInActiveOver: safeDeliveries,
    inProgress: started,
    startedOver,
    currentOver: started ? activeOver : null,
    openOver,
    locked: started,
  };
}

export type PredictionWindow = ReturnType<typeof predictionWindow>;
