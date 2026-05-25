import type { FeedSource } from '../types.js';

export const FEEDS: FeedSource[] = [
  {
    id: 'arxiv-ai',
    name: 'arXiv cs.AI',
    url: 'https://rss.arxiv.org/rss/cs.AI',
    weight: 0.8,
    topics: ['ai-research'],
    kind: 'research',
  },
  {
    id: 'arxiv-lg',
    name: 'arXiv cs.LG',
    url: 'https://rss.arxiv.org/rss/cs.LG',
    weight: 0.8,
    topics: ['ai-research'],
    kind: 'research',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    url: 'https://openai.com/news/rss.xml',
    weight: 1.6,
    topics: ['ai-industry', 'ai-research'],
    kind: 'vendor',
  },
  {
    id: 'deepmind',
    name: 'Google DeepMind',
    url: 'https://deepmind.google/blog/rss.xml',
    weight: 1.6,
    topics: ['ai-research'],
    kind: 'vendor',
  },
  {
    id: 'google-research',
    name: 'Google Research',
    url: 'https://research.google/blog/rss/',
    weight: 1.4,
    topics: ['ai-research'],
    kind: 'research',
  },
  {
    id: 'techcrunch',
    name: 'TechCrunch',
    url: 'https://techcrunch.com/feed/',
    weight: 1.0,
    topics: ['startups-funding', 'ai-industry', 'consumer-tech'],
    kind: 'news',
  },
  {
    id: 'theverge',
    name: 'The Verge',
    url: 'https://www.theverge.com/rss/index.xml',
    weight: 1.0,
    topics: ['consumer-tech', 'ai-industry', 'policy'],
    kind: 'news',
  },
  {
    id: 'arstechnica',
    name: 'Ars Technica',
    url: 'https://feeds.arstechnica.com/arstechnica/index',
    weight: 1.3,
    topics: ['consumer-tech', 'security', 'space-science', 'software-engineering'],
    kind: 'news',
  },
  {
    id: 'hackernews',
    name: 'Hacker News',
    url: 'https://hnrss.org/frontpage?points=250',
    weight: 1.2,
    topics: ['software-engineering', 'ai-industry', 'startups-funding'],
    kind: 'community',
  },
];

export function feedById(id: string): FeedSource | undefined {
  return FEEDS.find((f) => f.id === id);
}
