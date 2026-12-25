import { refreshIntelligence, getIntelligence, type IntelligenceSnapshot } from './intelligenceService.js';

export type CachedAnalytics = {
  asOfSeq: number;
  winProbability: IntelligenceSnapshot['winProbability'];
  momentum: IntelligenceSnapshot['momentum'];
  highlights: IntelligenceSnapshot['highlights'];
  derived: IntelligenceSnapshot['derived'];
};

/** Adapter for legacy analytics endpoints; the unified engine does the work. */
export async function refreshAnalytics(matchId: string): Promise<CachedAnalytics | null> {
  const snap = await refreshIntelligence(matchId);
  if (!snap) return null;
  return {
    asOfSeq: snap.asOfSeq,
    winProbability: snap.winProbability,
    momentum: snap.momentum,
    highlights: snap.highlights,
    derived: snap.derived,
  };
}

export function getCachedAnalytics(_matchId: string): CachedAnalytics | undefined {
  const snap = getIntelligence();
  if (!snap) return undefined;
  return {
    asOfSeq: snap.asOfSeq,
    winProbability: snap.winProbability,
    momentum: snap.momentum,
    highlights: snap.highlights,
    derived: snap.derived,
  };
}

export async function getAnalytics(matchId: string): Promise<CachedAnalytics | null> {
  return getCachedAnalytics(matchId) ?? refreshAnalytics(matchId);
}

export { ensureIntelligence, exploreWhatIf } from './intelligenceService.js';
