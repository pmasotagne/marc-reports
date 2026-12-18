import type { MarcFilter, MarcFilterGroup, MarcFilterJoin, MarcFilterReference } from '../models/types';
export type FilterNode = MarcFilterGroup | MarcFilterReference;
export function isFilterGroup(node: FilterNode): node is MarcFilterGroup { return !!node && Array.isArray((node as MarcFilterGroup).children); }
function joinFor(node: FilterNode, group: MarcFilterGroup): MarcFilterJoin {
  return node.joinWith === 'OR' ? 'OR' : node.joinWith === 'AND' ? 'AND' : group.operator;
}

export function legacyFilterTree(filters: MarcFilter[], join: MarcFilterJoin = 'AND'): MarcFilterGroup {
  const groups = new Map<string, MarcFilter[]>();
  filters.forEach(filter => {
    const name = filter.group?.trim() || 'A';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(filter);
  });
  return { id: 'root', operator: join, children: Array.from(groups.values()).map<FilterNode>((items, index) => {
    const id = 'group_' + index;
    const operators = items.slice(1).map(item => item.joinWith === 'OR' ? 'OR' : 'AND');
    if (new Set(operators).size <= 1) return { id, operator: operators[0] || 'AND', children: items.map(item => ({ filterId: item.id })) };
    let expression: FilterNode = { filterId: items[0].id };
    items.slice(1).forEach((item, i) => expression = { id: id + '_' + i, operator: item.joinWith === 'OR' ? 'OR' : 'AND', children: [expression, { filterId: item.id }] });
    return expression;
  }) };
}

export function normalizeFilterTree(raw: unknown, filters: MarcFilter[]): MarcFilterGroup | null {
  const ids = new Set(filters.map(filter => filter.id));
  const used = new Set<string>();
  const seen = new WeakSet<object>();
  let budget = 2000;
  const read = (value: any, depth: number): FilterNode | null => {
    if (!value || typeof value !== 'object' || depth > 32 || --budget < 0 || seen.has(value)) return null;
    seen.add(value);
    const join = value.joinWith === 'OR' || value.joinWith === 'AND' ? { joinWith: value.joinWith as MarcFilterJoin } : {};
    if (!Array.isArray(value.children)) {
      const id = String(value.filterId || '');
      if (!ids.has(id) || used.has(id)) return null;
      used.add(id);
      return { filterId: id, ...join };
    }
    const children = value.children.map(child => read(child, depth + 1)).filter(Boolean) as FilterNode[];
    return { id: String(value.id || 'group_' + budget), operator: value.operator === 'OR' ? 'OR' : 'AND', children, ...join };
  };
  const root = read(raw, 0);
  if (!root || !isFilterGroup(root)) return null;
  // Conditions cannot silently disappear because an imported expression omitted their IDs.
  filters.filter(filter => !used.has(filter.id)).forEach(filter => root.children.push({ filterId: filter.id }));
  return root;
}

/** Disabled/invalid conditions are absent, including otherwise empty subgroups in OR expressions. */
export function evaluateFilterTree(root: MarcFilterGroup, filters: MarcFilter[], matches: (filter: MarcFilter) => boolean): boolean {
  const byId = new Map(filters.filter(filter => filter.enabled !== false).map(filter => [filter.id, filter]));
  const visit = (node: FilterNode): boolean | null => {
    if (!isFilterGroup(node)) { const filter = byId.get(node.filterId); return filter ? matches(filter) : null; }
    const values = node.children.map(child => ({ child, value: visit(child) })).filter(item => item.value !== null);
    if (!values.length) return null;
    // AND binds more tightly than OR; nested groups establish explicit parentheses.
    let conjunction = !!values[0].value;
    let result = false;
    values.slice(1).forEach(item => {
      if (joinFor(item.child, node) === 'AND') conjunction = conjunction && !!item.value;
      else { result = result || conjunction; conjunction = !!item.value; }
    });
    return result || conjunction;
  };
  return visit(root) ?? true;
}

export function describeFilterTree(root: MarcFilterGroup, describe: (id: string) => string, joinLabel: (join: MarcFilterJoin) => string): string {
  const visit = (node: FilterNode): string => {
    if (!isFilterGroup(node)) return describe(node.filterId);
    const parts = node.children.map(child => ({ child, text: visit(child) })).filter(item => !!item.text);
    if (!parts.length) return '';
    const clauses: string[][] = [[parts[0].text]];
    parts.slice(1).forEach(item => {
      if (joinFor(item.child, node) === 'OR') clauses.push([item.text]);
      else clauses[clauses.length - 1].push(item.text);
    });
    return '(' + clauses.map(clause => {
      const text = clause.join(' ' + joinLabel('AND') + ' ');
      return clauses.length > 1 && clause.length > 1 ? '(' + text + ')' : text;
    }).join(' ' + joinLabel('OR') + ' ') + ')';
  };
  return visit(root);
}
