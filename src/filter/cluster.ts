import type { ScoredItem } from '../types.js';
import { jaccard } from '../ingest/normalize.js';

const SIMILARITY_THRESHOLD = 0.42;

export interface Cluster {
  lead: ScoredItem;
  members: ScoredItem[];
  alsoReportedBy: string[];
  corroboration: number;
}

function sameStory(a: ScoredItem, b: ScoredItem): boolean {
  if (a.canonicalUrl === b.canonicalUrl) return true;
  return jaccard(a.titleTokens, b.titleTokens) >= SIMILARITY_THRESHOLD;
}

export function clusterItems(items: ScoredItem[]): Cluster[] {
  const ordered = [...items].sort((a, b) => b.prefilterScore - a.prefilterScore);
  const clusters: Cluster[] = [];

  for (const item of ordered) {
    const existing = clusters.find((cluster) => cluster.members.some((member) => sameStory(member, item)));
    if (existing) {
      existing.members.push(item);
      continue;
    }
    clusters.push({ lead: item, members: [item], alsoReportedBy: [], corroboration: 1 });
  }

  for (const cluster of clusters) {
    const sources = new Set(cluster.members.map((member) => member.sourceName));
    cluster.corroboration = sources.size;
    cluster.alsoReportedBy = [...sources].filter((name) => name !== cluster.lead.sourceName);

    const best = cluster.members.reduce((winner, candidate) => {
      const winnerScore = winner.prefilterScore + (winner.sourceKind === 'news' ? 0.2 : 0);
      const candidateScore = candidate.prefilterScore + (candidate.sourceKind === 'news' ? 0.2 : 0);
      return candidateScore > winnerScore ? candidate : winner;
    }, cluster.members[0] as ScoredItem);
    cluster.lead = best;
    cluster.alsoReportedBy = [...sources].filter((name) => name !== best.sourceName);
  }

  return clusters.sort((a, b) => {
    const aScore = a.lead.prefilterScore + (a.corroboration - 1) * 0.5;
    const bScore = b.lead.prefilterScore + (b.corroboration - 1) * 0.5;
    return bScore - aScore;
  });
}
