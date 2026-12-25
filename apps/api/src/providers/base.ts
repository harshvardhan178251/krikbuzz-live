import type { ExtraType, WicketType } from '../cricket.js';

/** Normalized external delivery, independent of the source provider's schema. */
export type ExternalDelivery = {
  externalDeliveryId: string;
  externalMatchId: string;
  innings: number;
  over: number;
  ballInOver: number;
  batter: string;
  bowler: string;
  runs: number;              // total team runs off the delivery
  batterRuns: number;
  extraRuns: number;
  extraType: ExtraType;
  isLegal: boolean;
  isDelivery: boolean;
  isWicket: boolean;
  wicketType: WicketType;
  bowlerWicket: boolean;
  bowlerRuns: number;
  /** Provider's event timestamp in epoch ms (may lag real time). */
  sourceTimestamp: number;
  /** Revision number > 0 marks a correction to an earlier delivery. */
  revision?: number;
  revisionOf?: string;
};

export type ExternalMatch = {
  externalId: string;
  name: string;
  teamA: string;
  teamB: string;
  status: string;
  startTime: number;
};

export interface CricketDataProvider {
  readonly name: string;
  fetchMatches(): Promise<ExternalMatch[]>;
  fetchDeliveries(externalMatchId: string, sinceTimestamp?: number): Promise<ExternalDelivery[]>;
  health(): Promise<{ ok: boolean; detail?: string }>;
}

export function deliveryFingerprint(d: ExternalDelivery): string {
  return JSON.stringify([
    d.innings, d.over, d.ballInOver, d.batter, d.bowler, d.runs,
    d.batterRuns, d.extraType, d.isWicket, d.wicketType, d.isLegal, d.isDelivery,
  ]);
}
