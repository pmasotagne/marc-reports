import type { ReportMode } from '../models/types';

/** Bounded concurrency, ordered results */
export async function orderedMap<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

export interface ValueGroup { value: string; count: number; ids: string[]; }
const identifiers = new WeakMap<ValueGroup, Set<string>>();
export function accumulateValue(groups: Map<string, ValueGroup>, value: string, id: string): void {
  const group = groups.get(value) || { value, count: 0, ids: [] };
  group.count++;
  const seen = identifiers.get(group) || new Set(group.ids);
  if (!seen.has(id)) { group.ids.push(id); seen.add(id); }
  identifiers.set(group, seen);
  groups.set(value, group);
}
export function analysisTable(groups: Map<string, ValueGroup>, mode: ReportMode): { headers: string[]; rows: string[][] } {
  const values = Array.from(groups.values())
    .filter(group => mode !== 'duplicates' || group.ids.length > 1)
    .sort((a, b) => mode === 'unique' ? a.value.localeCompare(b.value) : b.count - a.count || a.value.localeCompare(b.value));
  return mode === 'unique'
    ? { headers: ['VALOR'], rows: values.map(group => [group.value]) }
    : { headers: ['VALOR', 'FREQUENCIA', 'REGISTRES', 'IDENTIFICADORS'], rows: values.map(group => [group.value, String(group.count), String(group.ids.length), group.ids.join(';')]) };
}
