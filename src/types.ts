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
  group?: string;
  name: string;
  url: string;
  weight: number;
  topics: Topic[];
  kind: 'news' | 'research' | 'vendor' | 'community';
}

export interface RawItem {
  sourceId: string;
  sourceGroup: string;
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

export interface ExtractedItem extends ScoredItem {
  bodyText: string;
  extractionSource: 'article' | 'feed';
  wordCount: number;
  corroboration: number;
  alsoReportedBy: string[];
}

export interface Judgement {
  significance: number;
  category: string;
  reason: string;
  isNoise: boolean;
}

export interface JudgedItem extends ExtractedItem {
  judgement: Judgement;
}

export interface Briefing {
  headline: string;
  body: string;
  whyItMatters: string;
}

export interface SummarizedItem extends JudgedItem {
  briefing: Briefing;
  groundingScore: number;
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
  itemsQueued: number;
  itemsSent: number;
  errors: string[];
}
