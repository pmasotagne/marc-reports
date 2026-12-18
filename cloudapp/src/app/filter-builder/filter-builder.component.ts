import { Component, EventEmitter, Input, OnChanges, Output } from '@angular/core';
import type { MarcFilter, MarcFilterGroup, MarcFilterJoin, MarcFilterOperator } from '../models/types';
import { FilterNode, isFilterGroup, legacyFilterTree, normalizeFilterTree } from '../services/filter-tree';

@Component({ selector: 'app-filter-builder', templateUrl: './filter-builder.component.html', styleUrls: ['./filter-builder.component.scss'] })
export class FilterBuilderComponent implements OnChanges {
  @Input() filters: MarcFilter[] = [];
  @Input() tree: MarcFilterGroup | null = null;
  @Input() rootJoin: MarcFilterJoin = 'AND';
  @Input() validationMessage: (filter: MarcFilter) => string = () => '';
  @Output() filtersChange = new EventEmitter<MarcFilter[]>();
  @Output() treeChange = new EventEmitter<MarcFilterGroup>();
  root: MarcFilterGroup = { id: 'root', operator: 'AND', children: [] };
  advanced = new Set<string>();
  readonly maxDepth = 3;
  readonly operators: Array<{ value: MarcFilterOperator; label: string }> = [
    { value: 'exists', label: 'm289' }, { value: 'not_exists', label: 'm290' },
    { value: 'contains', label: 'm291' }, { value: 'not_contains', label: 'm292' },
    { value: 'equals', label: 'm293' }, { value: 'not_equals', label: 'm294' },
    { value: 'in', label: 'm295' }, { value: 'not_in', label: 'm296' }
  ];
  ngOnChanges(): void { this.root = normalizeFilterTree(this.tree, this.filters) || legacyFilterTree(this.filters, this.rootJoin); }
  private id(prefix: string): string { return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10); }
  private commit(): void { this.tree = this.root; this.filtersChange.emit([...this.filters]); this.treeChange.emit(this.root); }
  asGroup(node: FilterNode): MarcFilterGroup | null { return isFilterGroup(node) ? node : null; }
  filterFor(node: FilterNode): MarcFilter | null { return isFilterGroup(node) ? null : this.filters.find(filter => filter.id === node.filterId) || null; }
  needsValue(operator: MarcFilterOperator): boolean { return operator !== 'exists' && operator !== 'not_exists'; }
  control(filter: MarcFilter): boolean { return /^00\d$/.test(filter.tag.trim()); }
  tagChanged(filter: MarcFilter): void {
    if (this.control(filter)) { filter.subfields = ''; filter.indicators = ''; }
    else { filter.start = null; filter.end = null; }
  }
  setOperator(group: MarcFilterGroup, operator: MarcFilterJoin): void {
    group.operator = operator;
    group.children.forEach(node => node.joinWith = operator);
    this.commit();
  }
  setJoin(node: FilterNode, join: MarcFilterJoin): void { node.joinWith = join; this.commit(); }
  addCondition(group: MarcFilterGroup): void {
    const filter: MarcFilter = { id: this.id('filter'), enabled: true, tag: '856', subfields: '', indicators: '', operator: 'exists', value: '', matchMode: 'any', start: null, end: null, repeatMin: null };
    this.filters = [...this.filters, filter]; group.children.push({ filterId: filter.id, joinWith: group.operator }); this.commit();
  }
  addGroup(parent: MarcFilterGroup, depth: number): void {
    if (depth >= this.maxDepth) return;
    const group: MarcFilterGroup = { id: this.id('group'), operator: 'AND', joinWith: parent.operator, children: [] };
    parent.children.push(group); this.addCondition(group);
  }
  duplicateCondition(group: MarcFilterGroup, filter: MarcFilter): void {
    const copy = { ...filter, id: this.id('filter') };
    this.filters = [...this.filters, copy];
    const position = group.children.findIndex(node => !isFilterGroup(node) && node.filterId === filter.id);
    group.children.splice(position + 1, 0, { filterId: copy.id, joinWith: group.children[position]?.joinWith || group.operator }); this.commit();
  }
  remove(parent: MarcFilterGroup, node: FilterNode): void {
    const ids = new Set<string>();
    const collect = (item: FilterNode) => { if (isFilterGroup(item)) item.children.forEach(collect); else ids.add(item.filterId); };
    collect(node); parent.children = parent.children.filter(item => item !== node);
    this.filters = this.filters.filter(filter => !ids.has(filter.id)); this.commit();
  }
  move(parent: MarcFilterGroup, index: number, delta: number): void {
    const target = index + delta; if (target < 0 || target >= parent.children.length) return;
    [parent.children[index], parent.children[target]] = [parent.children[target], parent.children[index]]; this.commit();
  }
  get groupDestinations(): Array<{ group: MarcFilterGroup; path: string }> {
    const result: Array<{ group: MarcFilterGroup; path: string }> = [];
    const visit = (group: MarcFilterGroup, path: string) => {
      result.push({ group, path });
      group.children.forEach((node, index) => { if (isFilterGroup(node)) visit(node, path ? path + '.' + (index + 1) : String(index + 1)); });
    };
    visit(this.root, ''); return result;
  }
  trackGroup(index: number, item: { group: MarcFilterGroup }): string { return item.group.id; }
  moveCondition(from: MarcFilterGroup, filter: MarcFilter, targetId: string): void {
    const target = this.groupDestinations.find(item => item.group.id === targetId)?.group;
    if (!target || target === from) return;
    const node = from.children.find(item => !isFilterGroup(item) && item.filterId === filter.id);
    if (!node) return;
    from.children = from.children.filter(item => item !== node);
    target.children.push({ ...node, joinWith: node.joinWith || from.operator }); this.commit();
  }
  toggleAdvanced(id: string): void { this.advanced.has(id) ? this.advanced.delete(id) : this.advanced.add(id); }
}
