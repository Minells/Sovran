/** The results of "Check features" (see core/providers/features.ts). */
export type FeatureId = 'tools' | 'tokenCounts' | 'cache' | 'reasoning' | 'images';

export interface FeatureResult {
  id: FeatureId;
  /** `unknown`: the answer does not settle it. */
  state: 'yes' | 'no' | 'unknown';
  detail: string;
  /** What to ask whoever runs the server, or to set in Sovran. */
  advice?: string;
}

/** Requests a check sends: one per feature, and the cache's prompt twice. */
export const FEATURE_REQUESTS = 6;
export const CACHE_PROMPT_TOKENS = 6000;
