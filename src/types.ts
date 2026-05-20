export type Topic =
  | 'ai-research'
  | 'ai-industry'
  | 'semiconductors'
  | 'software-engineering'
  | 'security'
  | 'infrastructure'
  | 'consumer-tech'
  | 'space-science'
  | 'startups-funding'
  | 'policy';

export interface FeedSource {
  id: string;
  name: string;
  url: string;
  weight: number;
  topics: Topic[];
  kind: 'news' | 'research' | 'vendor' | 'community';
}

export interface RawItem {
  sourceId: string;
  sourceName: string;
  sourceWeight: number;
  sourceKind: FeedSource['kind'];
  topics: Topic[];
  title: string;
  link: string;
  summary: string;
  publishedAt: number;
  guid: string;
}

export interface ScoredItem extends RawItem {
  canonicalUrl: string;
  dedupKey: string;
  titleTokens: string[];
  prefilterScore: number;
  prefilterReasons: string[];
}

export interface RunStats {
  startedAt: number;
  finishedAt: number;
  feedsPolled: number;
  feedsFailed: number;
  itemsSeen: number;
  itemsNew: number;
  itemsPrefiltered: number;
  itemsExtracted: number;
  itemsJudged: number;
  itemsPassed: number;
  itemsSummarized: number;
  itemsRejectedUngrounded: number;
  itemsSent: number;
  errors: string[];
}
