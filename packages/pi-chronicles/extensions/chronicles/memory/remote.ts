import type { OkfSearchOptions } from 'okf-search-native';
import type { ChroniclesRuntime } from '../capture.js';
import type { MemoryBundle } from './config.js';
import type { MemorySearchResult } from './search.js';

export type MemoryRefreshResult = Pick<MemorySearchResult, 'partial' | 'warnings'>;

/** The daemon owns the index. Pi sends queries and source locators, never Markdown. */
export class RemoteMemorySearch {
  constructor(private readonly runtime: ChroniclesRuntime) {}

  async search(
    query: string,
    bundles: readonly MemoryBundle[],
    options?: OkfSearchOptions,
    signal?: AbortSignal,
    registeredBundles: readonly MemoryBundle[] = bundles,
  ): Promise<MemorySearchResult> {
    return this.runtime.request(
      'knowledge_search',
      {
        query,
        bundles,
        options: options ?? {},
        registeredBundles,
      },
      signal,
    ) as Promise<MemorySearchResult>;
  }

  async register(registeredBundles: readonly MemoryBundle[]): Promise<void> {
    await this.runtime.request('knowledge_register', { registeredBundles });
  }

  async changed(
    registeredBundles: readonly MemoryBundle[],
    bundle: MemoryBundle,
    path: string,
    signal?: AbortSignal,
  ): Promise<MemoryRefreshResult> {
    return this.runtime.request(
      'knowledge_changed',
      { registeredBundles, bundle, path },
      signal,
    ) as Promise<MemoryRefreshResult>;
  }

  async refresh(
    bundles: readonly MemoryBundle[],
    signal?: AbortSignal,
  ): Promise<MemoryRefreshResult> {
    return this.runtime.request(
      'knowledge_refresh',
      { bundles, registeredBundles: bundles },
      signal,
    ) as Promise<MemoryRefreshResult>;
  }
}
