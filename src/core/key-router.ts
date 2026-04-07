import type { ICounterStore, IUsageStore } from '../storage/interfaces.js';
import type { ApiKey, RoutingStrategy } from '../types/index.js';

export class KeyRouter {
  private counterStore: ICounterStore;
  private usageStore: IUsageStore;
  private strategy: RoutingStrategy;

  constructor(counterStore: ICounterStore, usageStore: IUsageStore, strategy: RoutingStrategy) {
    this.counterStore = counterStore;
    this.usageStore = usageStore;
    this.strategy = strategy;
  }

  getStrategy(): RoutingStrategy {
    return this.strategy;
  }

  setStrategy(strategy: RoutingStrategy): void {
    this.strategy = strategy;
  }

  /** Pick the next key from the given list of healthy keys */
  async pick(keys: ApiKey[]): Promise<ApiKey> {
    if (keys.length === 1) return keys[0];

    switch (this.strategy) {
      case 'round-robin':
        return this.roundRobin(keys);
      case 'least-used':
        return this.leastUsed(keys);
      case 'random':
        return this.random(keys);
      case 'priority':
        return this.priority(keys);
    }
  }

  private async roundRobin(keys: ApiKey[]): Promise<ApiKey> {
    // Atomic INCR — each caller gets a unique counter
    const counter = await this.counterStore.incrRoundRobin(keys[0].provider);
    const index = (counter - 1) % keys.length;
    return keys[index];
  }

  private async leastUsed(keys: ApiKey[]): Promise<ApiKey> {
    const usageCounts = await this.usageStore.getUsageCountBulk(keys.map((k) => k.id));
    let minCount = Infinity;
    let picked = keys[0];
    for (const key of keys) {
      const count = usageCounts.get(key.id) ?? 0;
      if (count < minCount) {
        minCount = count;
        picked = key;
      }
    }
    return picked;
  }

  private async random(keys: ApiKey[]): Promise<ApiKey> {
    const index = Math.floor(Math.random() * keys.length);
    return keys[index];
  }

  private async priority(keys: ApiKey[]): Promise<ApiKey> {
    // Sort by priority descending, pick highest
    // Among equal priority, round-robin
    const sorted = [...keys].sort((a, b) => b.priority - a.priority);
    const highestPriority = sorted[0].priority;
    const topKeys = sorted.filter((k) => k.priority === highestPriority);
    if (topKeys.length === 1) return topKeys[0];
    // Round-robin among top priority keys
    const counter = await this.counterStore.incrRoundRobin(`${topKeys[0].provider}:priority`);
    const index = (counter - 1) % topKeys.length;
    return topKeys[index];
  }
}
