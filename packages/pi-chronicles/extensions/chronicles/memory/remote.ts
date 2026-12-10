import type { OkfSearchOptions } from 'okf-search-native';
import type { ChroniclesRuntime } from '../capture.js';
import type { MemoryBundle } from './config.js';
import type { MemorySearchResult } from './search.js';

/** Mmap search and all index mutations run in the shared daemon.
 * Pi only sends the selected bundle locations and the query over local IPC.
 */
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

  async refresh(bundles: readonly MemoryBundle[], signal?: AbortSignal): Promise<void> {
    await this.runtime.request(
      'knowledge_refresh',
      { bundles, registeredBundles: bundles },
      signal,
    );
  }

  reset(): void {
    /* The writer reconciles Markdown on every request. */
  }
  async close(): Promise<void> {
    /* Daemon survives Pi session exit. */
  }
}
