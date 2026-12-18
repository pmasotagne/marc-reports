import { legacyFilterTree, normalizeFilterTree, evaluateFilterTree, describeFilterTree } from '../services/filter-tree';
import { tr, I18nService } from '../i18n/i18n.service';
import { templateType } from '../services/template-types';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { AlertService } from '@exlibris/exl-cloudapp-angular-lib';
import { AlmaApiService } from '../services/alma-api.service';
import { MarcService } from '../services/marc.service';
import { SftpService } from '../services/sftp.service';
import { ZipService } from '../services/zip.service';
import { readCheckpoint, writeCheckpoint, deleteCheckpoint } from '../services/checkpoint-store';
import { MarcRecordCache } from '../services/marc-record-cache';
import { rowsPerFileError, MAX_ROWS_PER_FILE } from '../services/report-limits';
import { orderedMap, accumulateValue, analysisTable, ValueGroup } from '../services/report-runner';
import { AppConfigService } from '../services/app-config.service';
import type { AlmaSet, AlmaSetMember, AppConfig, CalculatedColumn, ContentType, FieldSpec, GeneratedFile, MarcDatafield, MarcFilter, MarcFilterJoin, MarcFilterOperator, MarcRecord, MarcStat, OutputFormat, ReportError, ReportGenerationSummary, ReportOptions, ReportRow, ReportTemplate, ReportDefaults, ReportMode, MarcFilterGroup } from '../models/types';
const WORKER_COUNT = 10;
const PAGE_SIZE = 50;
const DEFAULT_BATCH = 1000;
const PREVIEW_COUNT = 10;
const PREVIEW_SCAN_LIMIT = 200;
const RECOMMEND_SFTP_THRESHOLD = 10000;
const WARN_LONG_RUN_THRESHOLD = 50000;
const LARGE_SET_SFTP_THRESHOLD = 100000;
const DETECTION_LIMIT = LARGE_SET_SFTP_THRESHOLD;
const CONTENT_TYPES: Record<string, {
    label: string;
    badge: string;
}> = {
    BIB: { label: "m015", badge: 'bib' },
    IEP: { label: "m016", badge: 'holding' },
    AUTH: { label: "m017", badge: 'auth' },
};
function chunkArray<T>(arr: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size)
        out.push(arr.slice(i, i + size));
    return out;
}
function formatDuration(ms: number): string {
    const s = Math.floor(ms / 1000);
    if (s < 60)
        return `${s}s`;
    return `${Math.floor(s / 60)}m ${s % 60}s`;
}
// ── Preview interface ────────────────────────────────────────────────────
export interface PreviewRow {
    mms_id: string;
    title: string;
    values: string[];
    cells: string[];
}
type PreviewMode = 'members' | 'withData' | 'mms';
interface MarcRecordIndex {
    datafields: Record<string, MarcDatafield[]>;
    controlfields: Record<string, string[]>;
}
interface PreparedRecords {
    scope: string;
    members: AlmaSetMember[];
    cache: MarcRecordCache;
    failedIndexes: number[];
    errors: ReportError[];
    createdAt: number;
}
interface DetectedColumn {
    spec: FieldSpec;
    label: string;
    matched: number;
    sample: string;
}
interface GenerationCounters {
    processed: number;
    written: number;
    skipped: number;
    filtered: number;
    files: number;
    statsTotal: number;
    statCounts: number[];
    holdingKeys?: string[];
}
interface CheckpointTransaction {
    files: GeneratedFile[];
    nextIndex: number;
    nextPart: number;
    analysisOffset: number;
    counters: GenerationCounters;
    errors: ReportError[];
    groups: ValueGroup[];
}
interface GenerationCheckpoint {
    version: 2;
    runId: string;
    members: AlmaSetMember[];
    template: ReportTemplate;
    destination: string;
    nextPart: number;
    errors: ReportError[];
    groups: ValueGroup[];
    counters: GenerationCounters;
    pending?: CheckpointTransaction;
    analysisOffset: number;
    setId: string;
    setName: string;
    contentType: string;
    nextIndex: number;
    totalMembers: number;
    reportName: string;
    uploadDuringGeneration: boolean;
    updatedAt: string;
    outputSpecs?: FieldSpec[];
    discoveryFailedIndexes?: number[];
    recordCacheId?: string;
}
@Component({
    selector: 'app-main',
    templateUrl: './main.component.html',
    styleUrls: ['./main.component.scss']
})
export class MainComponent implements OnInit, OnDestroy {
    readonly t = tr;
    // ── Sets ────────────────────────────────────────────────────────────────
    sets: AlmaSet[] = [];
    filteredSets: AlmaSet[] = [];
    selectedSet: AlmaSet | null = null;
    totalMembers = 0;
    currentPage = 1;
    loading = false;
    searchQuery = '';
    typeFilter = '';
    contentFilter = '';
    // ── Report options ────────────────────────────────────────────────────
    reportName = 'informe';
    templateReference: { title: string; description: string } | null = null;
    outputFormat: OutputFormat = 'csv';
    includeIndicators = false;
    subfieldSep = ' ';
    multiSep = ';';
    showAdvanced = false;
    showExportOptions = false;
    showAnalysis = false;
    showHelp = false;
    choosingSet = false;
    logExpanded = false;
    // Additional advanced options (point 5)
    skipEmptyRows = true; // Skip records where ALL requested fields are empty
    includeLeader = false; // Add a LEADER column to the CSV
    includeNetworkZoneId = false; // Add the Network Zone MMS identifier when returned by Alma
    includeStats = false; // Calculate coverage statistics for each column
    maxRowsPerFile = DEFAULT_BATCH;
    filterTree: MarcFilterGroup | null = null;
    readonly filterValidation = (filter: MarcFilter): string => this.filterRowMessage(this.filters.indexOf(filter));
    filterGroupsJoin: MarcFilterJoin = 'AND';
    holdingsMode: 'members' | 'all' = 'members';
    reportMode: ReportMode = 'rows';
    analysisColumn = 0;
    analysisField: string | undefined;
    comparisonEnabled = false;
    comparisonLeft = '008[7-10]';
    comparisonRight = '264c';
    differencesOnly = false;
    showCalculated = false;
    showFilters = false;
    workflowStep: 'set' | 'report' | 'results' = 'set';
    previewRejectedFilters = 0;
    previewRejectedEmpty = 0;
    previewFailed = 0;
    private retryMembers: AlmaSetMember[] | null = null;
    private retryTemplate: ReportTemplate | null = null;
    private lastRunTemplate: ReportTemplate | null = null;
    private activeRunId = '';
    private activePart = 1;
    get busy(): boolean { return this.generating || this.sftpUploading || this.previewLoading || this.detectingFields; }
    get visiblePresetKeys(): string[] {
        return this.marc.presetKeys.filter(key => this.marc.PRESETS[key].contentType === this.selectedSet?.contentType);
    }
    get isAdmin(): boolean { return this.appConfigService.isAdmin === true; }
    get visibleInstitutionalTemplates(): ReportTemplate[] {
        return (this.loadConfig().institutionalTemplates || []).filter(template => templateType(template) === this.selectedSet?.contentType);
    }
    templateTitle(template: ReportTemplate): string { return template.titleKey ? tr(template.titleKey) : template.title; }
    get visibleTemplates(): ReportTemplate[] {
        return this.customTemplates.filter(template => templateType(template) === this.selectedSet?.contentType);
    }
    get advancedSummary(): string {
        const parts: string[] = [];
        if (this.calculatedColumns.length) parts.push(tr('m605', { p0: this.calculatedColumns.length }));
        if (this.activeFilters.length) parts.push(tr('m606', { p0: this.activeFilters.length }));
        if (this.comparisonEnabled) parts.push(tr('m607'));
        if (this.reportMode !== 'rows') parts.push(tr(({ unique: 'm084', frequency: 'm085', duplicates: 'm086' })[this.reportMode]));
        return parts.join(' · ');
    }
    get exportSummary(): string {
        return this.outputFormat.toUpperCase() + ' · ' + (this.fileRowLimitError || tr('m608', { p0: Number(this.maxRowsPerFile).toLocaleString(this.i18n.locale) }));
    }
    toggleCalculatedHelp(): void { this.showCalculatedHelp = !this.showCalculatedHelp; if (this.showCalculatedHelp)
        { this.showAdvanced = true; this.showCalculated = true; } }
    toggleFilterHelp(): void { this.showFilterHelp = !this.showFilterHelp; if (this.showFilterHelp)
        { this.showAdvanced = true; this.showFilters = true; } }
    showAnalysisHelp = false;
    get filterGroupNames(): string[] {
        return Array.from(new Set(this.filters.map(filter => filter.group?.trim() || 'A')));
    }
    addFilterGroup(): void {
        const existing = new Set(this.filterGroupNames);
        let n = 1;
        while (existing.has('G' + n))
            n++;
        this.addFilter('G' + n);
    }
    renameFilterGroup(oldName: string, name: string): void {
        const clean = name.trim();
        if (!clean || (clean !== oldName && this.filterGroupNames.includes(clean)))
            return;
        this.filters.filter(filter => (filter.group?.trim() || 'A') === oldName).forEach(filter => filter.group = clean);
    }
    removeFilterGroup(group: string): void { this.filters = this.filters.filter(filter => (filter.group?.trim() || 'A') !== group); }
    isFirstInFilterGroup(index: number): boolean {
        const group = this.filters[index]?.group?.trim() || 'A';
        return this.filters.findIndex(filter => filter.enabled && (filter.group?.trim() || 'A') === group) === index;
    }
    get filterDescription(): string {
        const active = new Map(this.activeFilters.map(filter => [filter.id, filter]));
        const tree = normalizeFilterTree(this.filterTree, this.filters) || legacyFilterTree(this.filters, this.filterGroupsJoin);
        return describeFilterTree(tree, id => {
            const filter = active.get(id);
            if (!filter) return '';
            const operator = tr(this.filterOperators.find(op => op.value === filter.operator)?.label || filter.operator);
            return `${filter.tag}${filter.subfields ? '$' + filter.subfields : ''} ${operator.toLowerCase()}${this.filterNeedsValue(filter.operator) ? ' «' + filter.value + '»' : ''}`;
        }, join => tr(join === 'OR' ? 'm440' : 'm439'));
    }
    private reportDefaults(): ReportDefaults {
        return {
            outputFormat: this.outputFormat, includeIndicators: this.includeIndicators, subfieldSep: this.subfieldSep,
            multiSep: this.multiSep, skipEmptyRows: this.skipEmptyRows, includeLeader: this.includeLeader,
            includeNetworkZoneId: this.includeNetworkZoneId, includeStats: this.includeStats, maxRowsPerFile: this.maxRowsPerFile,
            filterGroupsJoin: this.filterGroupsJoin,
            holdingsMode: this.holdingsMode, reportMode: this.reportMode, analysisColumn: this.analysisColumn,
            analysisField: this.parsedSpecs.some(spec => spec.tag.includes('?'))
                ? (this.valueHeaders[this.analysisColumn] || this.analysisField) : undefined,
            comparisonEnabled: this.comparisonEnabled, comparisonLeft: this.comparisonLeft,
            comparisonRight: this.comparisonRight, differencesOnly: this.differencesOnly,
        };
    }
    private applyReportDefaults(defaults: ReportDefaults): void {
        Object.keys(this.reportDefaults()).forEach(key => {
            if (defaults[key] !== undefined)
                this[key] = key === 'holdingsMode' ? (defaults.holdingsMode === 'all' ? 'all' : 'members') : defaults[key];
        });
    }
    private captureTemplate(title = this.reportName): ReportTemplate {
        return JSON.parse(JSON.stringify({
            id: this.createLocalId('template'), title, contentType: this.selectedSet?.contentType || 'BIB', fields: this.parsedSpecs.map(spec => this.marc.specLabel(spec)).join('\n'),
            calculatedColumns: this.validCalculatedColumns, filters: this.filters, filterTree: normalizeFilterTree(this.filterTree, this.filters) || legacyFilterTree(this.filters, this.filterGroupsJoin), options: this.reportDefaults(),
            excludedFields: this.excludedFields,
        }));
    }
    async saveCurrentTemplate(): Promise<void> {
        const error = this.validationError();
        if (error) {
            this.alert.error(error);
            return;
        }
        const template = this.captureTemplate(this.reportName.trim() || tr("m281"));
        const config = { ...this.loadConfig(), reportTemplates: [...this.customTemplates, template] };
        try {
            await this.appConfigService.save(config);
            this.appConfig = config;
            this.loadCustomTemplates();
            this.alert.success(tr("m282"));
        } catch (error) { this.alert.error((error as Error).message || tr('m380')); }
    }
    private validationError(): string {
        if (this.fileRowLimitError) { this.showExportOptions = true; return this.fileRowLimitError; }
        const calc = this.calculatedColumns.findIndex((_, i) => !!this.calculatedColumnMessage(i));
        if (calc >= 0) {
            this.showAdvanced = this.showCalculated = true;
            return tr("m283", { p0: calc + 1, p1: this.calculatedColumnMessage(calc) });
        }
        const filter = this.filters.findIndex((item, i) => item.enabled && !!this.filterRowMessage(i));
        if (filter >= 0) {
            this.showAdvanced = this.showFilters = true;
            return tr("m284", { p0: filter + 1, p1: this.filterRowMessage(filter) });
        }
        const field = this.fieldRows.findIndex((_, i) => !!this.fieldRowMessage(i));
        if (field >= 0)
            return tr("m285", { p0: field + 1, p1: this.fieldRowMessage(field) });
        if (this.comparisonEnabled) {
            for (const expression of [this.comparisonLeft, this.comparisonRight]) {
                const error = this.validateCalculatedExpression(expression);
                if (error) {
                    this.showAdvanced = this.showAnalysis = true;
                    return tr("m286") + " " + error;
                }
            }
        }
        if (!this.hasOutputColumns && !this.comparisonEnabled)
            return tr("m287");
        if (this.reportMode !== 'rows' && (this.analysisColumn < 0 || this.analysisColumn >= this.valueHeaders.length) &&
            !(this.analysisField && this.parsedSpecs.some(spec => spec.tag.includes('?')))) {
            this.showAdvanced = this.showAnalysis = true;
            return tr("m288");
        }
        return '';
    }
    get fileRowLimitError(): string { return rowsPerFileError(this.maxRowsPerFile); }
    get valueHeaders(): string[] {
        return [...this.outputSpecs.map(spec => this.marc.specLabel(spec)), ...this.validCalculatedColumns.map(col => col.label),
            ...(this.comparisonEnabled ? ['VALOR_A', 'VALOR_B', 'COMPARACIO'] : [])];
    }
    private resolvedFieldSpecs: FieldSpec[] | null = null;
    private resolvedFieldKey = '';
    excludedFields: string[] = [];
    detectingFields = false;
    detectionProgress = '';
    detectedColumns: DetectedColumn[] = [];
    detectedRecordCount = 0;
    detectionError = '';
    private detectionKey = '';
    private preparedRecords: PreparedRecords | null = null;
    private get recordScope(): string {
        return JSON.stringify([this.selectedSet?.id, this.selectedSet?.contentType, this.holdingsMode]);
    }
    get hasPreparedRecords(): boolean { return this.preparedRecords?.scope === this.recordScope; }
    get hasDetectedColumns(): boolean { return this.hasPreparedRecords && this.detectionKey === this.fieldSchemaKey; }
    get detectedAt(): number { return this.hasPreparedRecords ? this.preparedRecords.createdAt : 0; }
    get detectionFailureCount(): number { return this.hasPreparedRecords ? this.preparedRecords.errors.length : 0; }
    get hasWildcardFields(): boolean { return this.parsedSpecs.some(spec => spec.tag.includes('?')); }
    isDetectedColumnSelected(label: string): boolean { return !this.excludedFields.includes(label); }
    private get fieldSchemaKey(): string {
        return JSON.stringify([this.selectedSet?.id, this.holdingsMode, this.parsedSpecs]);
    }
    get outputSpecs(): FieldSpec[] {
        return (this.resolvedFieldSpecs !== null && this.resolvedFieldKey === this.fieldSchemaKey
            ? this.resolvedFieldSpecs : this.parsedSpecs).filter(spec => !this.excludedFields.includes(this.marc.specLabel(spec)));
    }
    selectDetectedColumn(label: string, selected: boolean): void {
        if (this.busy) return;
        const analysis = this.valueHeaders[this.analysisColumn];
        this.excludedFields = this.excludedFields.filter(value => value !== label);
        if (!selected) this.excludedFields.push(label);
        this.analysisColumn = this.valueHeaders.indexOf(analysis);
        this.analysisField = this.analysisColumn >= 0 ? analysis : undefined;
    }
    selectAllDetectedColumns(selected: boolean): void {
        if (this.busy) return;
        this.excludedFields = selected ? [] : this.detectedColumns.map(column => column.label);
        this.analysisColumn = 0;
        this.analysisField = this.valueHeaders[0];
    }
    private setOutputSpecs(specs: FieldSpec[], remapAnalysis = true): void {
        const selectedHeader = this.analysisField || this.valueHeaders[this.analysisColumn];
        this.resolvedFieldSpecs = specs;
        this.resolvedFieldKey = this.fieldSchemaKey;
        if (!remapAnalysis) return;
        const selectedIndex = this.valueHeaders.indexOf(selectedHeader);
        this.analysisColumn = Math.max(0, selectedIndex);
        this.analysisField = this.valueHeaders[this.analysisColumn];
        if (this.reportMode !== 'rows' && selectedIndex < 0)
            throw new Error(tr('m568'));
    }
    previewHeaderLabel(header: string, column: number): string {
        const fixed = 3 + (this.selectedSet?.contentType === 'IEP' ? 1 : 0) + (this.includeNetworkZoneId ? 1 : 0) + (this.includeLeader ? 1 : 0);
        if (this.reportMode === 'rows' && column >= fixed && !(this.comparisonEnabled && column >= this.previewHeaders.length - 3)) return header;
        const labels: Record<string, string> = { MMS_ID: 'm535', TIPUS: 'm536', TITOL: 'm537', HOLDING_ID: 'm538', NZ_MMS_ID: 'm539', LEADER: 'm540', VALOR_A: 'm541', VALOR_B: 'm542', COMPARACIO: 'm543', VALOR: 'm437', FREQUENCIA: 'm544', REGISTRES: 'm545', IDENTIFICADORS: 'm546' };
        return labels[header] ? tr(labels[header]) : header;
    }
    previewCellValue(value: string, column: number): string {
        if (this.reportMode !== 'rows') {
            if (this.comparisonEnabled && this.analysisColumn === this.valueHeaders.length - 1 && column === 0) {
                return value === 'IGUAL' ? tr('m547') : value === 'DIFERENT' ? tr('m548') : value;
            }
            return value;
        }
        if (column === 1) return this.getContentTypeLabel(value === 'bib' ? 'BIB' : value === 'holding' ? 'IEP' : value === 'authority' ? 'AUTH' : value);
        if (this.comparisonEnabled && column === this.previewHeaders.length - 1) {
            return value === 'IGUAL' ? tr('m547') : value === 'DIFERENT' ? tr('m548') : value;
        }
        return value;
    }
    private processRecord(record: MarcRecord, specs: FieldSpec[] = this.outputSpecs): {
        row?: ReportRow;
        reason?: 'filter' | 'empty';
    } {
        const index = this.buildRecordIndex(record);
        const opts = this.buildOpts();
        if (!this.recordMatchesFilters(record, this.activeFilters, opts, index))
            return { reason: 'filter' };
        const values = [...this.extractMarcDataFromIndex(index, specs, opts),
            ...this.evaluateCalculatedColumns(record, this.validCalculatedColumns, opts, index)];
        if (this.comparisonEnabled) {
            const left = this.evaluateCalculatedExpression(record, index, this.comparisonLeft, opts);
            const right = this.evaluateCalculatedExpression(record, index, this.comparisonRight, opts);
            if (this.differencesOnly && left === right)
                return { reason: 'filter' };
            values.push(left, right, left === right ? 'IGUAL' : 'DIFERENT');
        }
        if (this.skipEmptyRows && this.isValuesEmpty([...values, ...(this.includeLeader ? [record.leader] : []),
            ...(this.includeNetworkZoneId ? [record.network_zone_mms_id || ''] : [])]))
            return { reason: 'empty' };
        const row: ReportRow = { mms_id: record.mms_id, holding_id: record.holding_id, rec_type: record.rec_type,
            title: record.title, network_zone_mms_id: record.network_zone_mms_id, values };
        (row as any)._leader = record.leader;
        return { row };
    }
    private rowCells(row: ReportRow): string[] {
        return [row.mms_id, row.rec_type, row.title, ...(this.selectedSet?.contentType === 'IEP' ? [row.holding_id || ''] : []),
            ...(this.includeNetworkZoneId ? [row.network_zone_mms_id || ''] : []),
            ...(this.includeLeader ? [(row as any)._leader || ''] : []), ...row.values];
    }
    private get rowHeaders(): string[] {
        return ['MMS_ID', 'TIPUS', 'TITOL', ...(this.selectedSet?.contentType === 'IEP' ? ['HOLDING_ID'] : []),
            ...(this.includeNetworkZoneId ? ['NZ_MMS_ID'] : []), ...(this.includeLeader ? ['LEADER'] : []), ...this.valueHeaders];
    }
    // ── Field builder ─────────────────────────────────
    fieldRows: {
        tag: string;
        subfields: string;
    }[] = [
        { tag: '245', subfields: 'a$b' },
        { tag: '100', subfields: 'a' },
    ];
    customTemplates: ReportTemplate[] = [];
    calculatedColumns: CalculatedColumn[] = [];
    filters: MarcFilter[] = [];
    showCalculatedHelp = false;
    showFilterHelp = false;
    readonly filterOperators: Array<{
        value: MarcFilterOperator;
        label: string;
    }> = [
        { value: 'exists', label: "m289" },
        { value: 'not_exists', label: "m290" },
        { value: 'contains', label: "m291" },
        { value: 'not_contains', label: "m292" },
        { value: 'equals', label: "m293" },
        { value: 'not_equals', label: "m294" },
        { value: 'in', label: "m295" },
        { value: 'not_in', label: "m296" },
    ];
    readonly filterJoins: Array<{
        value: MarcFilterJoin;
        label: string;
    }> = [
        { value: 'AND', label: 'm439' },
        { value: 'OR', label: 'm440' },
    ];
    get validCalculatedColumns(): CalculatedColumn[] {
        return this.calculatedColumns
            .map(col => ({
            id: col.id || '',
            label: col.label.trim(),
            expression: col.expression.trim(),
        }))
            .filter(col => col.label.length > 0 && col.expression.length > 0);
    }
    get activeFilters(): MarcFilter[] {
        return this.filters.filter(filter => filter.enabled && !this.filterRowMessage(this.filters.indexOf(filter)));
    }
    get outputColumnCount(): number {
        return this.outputSpecs.length + this.validCalculatedColumns.length;
    }
    get hasOutputColumns(): boolean {
        return this.outputColumnCount > 0 || this.includeLeader || this.includeNetworkZoneId || this.comparisonEnabled ||
            (this.detectionFailureCount > 0 && this.parsedSpecs.length > 0);
    }
    get parsedSpecs(): FieldSpec[] {
        return this.fieldRows
            .filter(r => r.tag && this.marc.isValidFieldTag(r.tag.trim()))
            .reduce<FieldSpec[]>((acc, r) => {
            const tag = r.tag.trim();
            if (!this.marc.isControlFieldTag(tag) && this.hasInvalidSubfields(r.subfields))
                return acc;
            const subs = r.subfields.trim()
                .split('$').map(p => p.trim().replace(/^\$/, '').toLowerCase())
                .filter(p => /^[a-z0-9]$/.test(p));
            const subfields = this.marc.isControlFieldTag(tag) || !subs.length ? null : subs;
            const key = tag + (subfields ? '_' + subfields.join('') : '_all');
            if (!acc.some(s => (s.tag + (s.subfields ? '_' + s.subfields.join('') : '_all')) === key)) {
                acc.push({ tag, subfields });
            }
            return acc;
        }, []);
    }
    isTagInvalid(tag: string): boolean {
        return !!tag && !this.marc.isValidFieldTag(tag.trim());
    }
    private hasInvalidSubfields(subfields: string): boolean {
        const raw = subfields.trim();
        if (!raw)
            return false;
        const parts = raw.split('$')
            .map(p => p.trim().replace(/^\$/, '').toLowerCase())
            .filter(p => p.length > 0);
        return parts.length === 0 || parts.some(p => !/^[a-z0-9]$/.test(p));
    }
    private normalizedFieldRowKey(row: {
        tag: string;
        subfields: string;
    }): string {
        const tag = row.tag.trim();
        if (!this.marc.isValidFieldTag(tag))
            return '';
        if (this.marc.isControlFieldTag(tag))
            return `${tag}_all`;
        const subs = row.subfields.trim()
            .split('$').map(p => p.trim().replace(/^\$/, '').toLowerCase())
            .filter(p => /^[a-z0-9]$/.test(p));
        return tag + (subs.length ? '_' + subs.join('') : '_all');
    }
    isFieldRowDuplicate(i: number): boolean {
        const key = this.normalizedFieldRowKey(this.fieldRows[i]);
        return !!key && this.fieldRows.findIndex(row => this.normalizedFieldRowKey(row) === key) !== i;
    }
    fieldRowMessage(i: number): string {
        const row = this.fieldRows[i];
        if (this.isTagInvalid(row.tag))
            return tr("m297");
        if (this.marc.isControlFieldTag(row.tag.trim()) && row.subfields.trim()) {
            return tr("m298");
        }
        if (!this.marc.isControlFieldTag(row.tag.trim()) && this.hasInvalidSubfields(row.subfields)) {
            return tr("m299");
        }
        if (this.isFieldRowDuplicate(i))
            return tr("m300");
        return '';
    }
    addFieldRow(): void { this.fieldRows.push({ tag: '', subfields: '' }); }
    removeFieldRow(i: number): void {
        if (this.fieldRows.length > 1)
            this.fieldRows.splice(i, 1);
    }
    moveRow(i: number, dir: -1 | 1): void {
        const j = i + dir;
        if (j < 0 || j >= this.fieldRows.length)
            return;
        [this.fieldRows[i], this.fieldRows[j]] = [this.fieldRows[j], this.fieldRows[i]];
    }
    draggedFieldRowIndex: number | null = null;
    fieldRowDropIndex: number | null = null;
    startFieldRowDrag(i: number, event: DragEvent): void {
        this.draggedFieldRowIndex = i;
        event.dataTransfer?.setData('text/plain', String(i));
        if (event.dataTransfer)
            event.dataTransfer.effectAllowed = 'move';
    }
    allowFieldRowDrop(event: DragEvent): void {
        if (this.draggedFieldRowIndex === null)
            return;
        event.preventDefault();
        if (event.dataTransfer)
            event.dataTransfer.dropEffect = 'move';
    }
    markFieldRowDropTarget(i: number): void {
        if (this.draggedFieldRowIndex === null || this.draggedFieldRowIndex === i)
            return;
        this.fieldRowDropIndex = i;
    }
    dropFieldRow(i: number, event: DragEvent): void {
        event.preventDefault();
        const from = this.draggedFieldRowIndex;
        this.endFieldRowDrag();
        if (from === null || from === i)
            return;
        const [row] = this.fieldRows.splice(from, 1);
        this.fieldRows.splice(i, 0, row);
    }
    endFieldRowDrag(): void {
        this.draggedFieldRowIndex = null;
        this.fieldRowDropIndex = null;
    }
    addCalculatedColumn(): void {
        this.calculatedColumns.push({
            id: this.createLocalId('calc'),
            label: '',
            expression: '',
        });
    }
    removeCalculatedColumn(i: number): void {
        this.calculatedColumns.splice(i, 1);
    }
    moveCalculatedColumn(i: number, dir: -1 | 1): void {
        const j = i + dir;
        if (j < 0 || j >= this.calculatedColumns.length)
            return;
        [this.calculatedColumns[i], this.calculatedColumns[j]] = [this.calculatedColumns[j], this.calculatedColumns[i]];
    }
    calculatedColumnMessage(i: number): string {
        const col = this.calculatedColumns[i];
        if (!col)
            return '';
        if (!col.label.trim() && !col.expression.trim())
            return '';
        if (!col.label.trim())
            return tr("m301");
        if (!col.expression.trim())
            return tr("m302");
        if (this.calculatedColumns.findIndex(other => other.label.trim().toLowerCase() === col.label.trim().toLowerCase()) !== i) {
            return tr("m303");
        }
        const expressionError = this.validateCalculatedExpression(col.expression);
        if (expressionError)
            return expressionError;
        return '';
    }
    private validateCalculatedExpression(expression: string): string {
        const raw = expression.trim();
        if (!raw)
            return tr("m302");
        let quote = '';
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            const prev = i > 0 ? raw[i - 1] : '';
            if ((ch === '"' || ch === "'") && prev !== '\\')
                quote = quote === ch ? '' : (quote ? quote : ch);
        }
        if (quote)
            return tr("m304");
        const fallbackParts = this.splitOutsideQuotes(raw, 'or');
        if (!fallbackParts.length)
            return tr("m305");
        for (const fallbackPart of fallbackParts) {
            const terms = this.splitOutsideQuotes(fallbackPart, '+');
            if (!terms.length)
                return tr("m305");
            for (const term of terms) {
                const value = term.trim();
                if (!value)
                    return tr("m306");
                if (/^(['"])([\s\S]*)\1$/.test(value))
                    continue;
                if (/^\d{3}\[\d+(?:-\d+)?\]$/.test(value))
                    continue;
                if (/^\d{3}(?:\$?[a-z0-9](?:\$?[a-z0-9])*)?$/i.test(value))
                    continue;
                return tr("m307", { p0: value });
            }
        }
        return '';
    }
    addFilter(group = this.filterGroupNames.slice(-1)[0] || 'A'): void {
        this.filters.push({
            id: this.createLocalId('filter'),
            enabled: true,
            joinWith: 'AND',
            group,
            tag: '856',
            subfields: '',
            indicators: '',
            operator: 'exists',
            value: '',
            start: null,
            end: null,
            repeatMin: null,
        });
    }
    removeFilter(i: number): void {
        this.filters.splice(i, 1);
    }
    filterNeedsValue(operator: MarcFilterOperator): boolean {
        return operator === 'contains' || operator === 'not_contains' ||
            operator === 'equals' || operator === 'not_equals' ||
            operator === 'in' || operator === 'not_in';
    }
    filterRowMessage(i: number): string {
        const filter = this.filters[i];
        if (!filter)
            return '';
        const tag = filter.tag.trim();
        if (!filter.enabled && !tag && !filter.value.trim())
            return '';
        if (!/^\d{3}$/.test(tag))
            return tr("m308");
        if (!this.marc.isControlFieldTag(tag) && this.hasInvalidSubfields(filter.subfields)) {
            return tr("m309");
        }
        if (this.marc.isControlFieldTag(tag) && filter.subfields.trim()) {
            return tr("m310");
        }
        if (filter.indicators.trim() && !/^[0-9a-zA-Z _#\\]{1,2}$/.test(filter.indicators.trim())) {
            return tr("m311");
        }
        if (this.filterNeedsValue(filter.operator) && !filter.value.trim()) {
            return tr("m312");
        }
        if (filter.start !== null && filter.start !== undefined && filter.end !== null && filter.end !== undefined &&
            Number(filter.start) > Number(filter.end)) {
            return tr("m313");
        }
        if (filter.repeatMin !== null && filter.repeatMin !== undefined && Number(filter.repeatMin) < 1) {
            return tr("m314");
        }
        return '';
    }
    applyPreset(key: string): void {
        const p = this.marc.PRESETS[key];
        if (!p)
            return;
        this.templateReference = null;
        this.excludedFields = [];
        this.applyTemplateFields(p.value);
    }
    applyCustomTemplate(template: ReportTemplate): void {
        if (this.busy)
            return;
        if (this.selectedSet && templateType(template) !== this.selectedSet.contentType) {
            this.alert.error(tr("m497")); return;
        }
        const description = (template.description || '').trim();
        this.templateReference = description ? { title: this.templateTitle(template), description } : null;
        this.filterGroupsJoin = template.options?.filterGroupsJoin === 'OR' ? 'OR' : 'AND';
        this.analysisField = template.options?.analysisField;
        this.excludedFields = [...(template.excludedFields || [])];
        if (template.options)
            this.applyReportDefaults(template.options);
        this.showCalculated = !!template.calculatedColumns?.length;
        this.showFilters = !!template.filters?.length;
        this.applyTemplateFields(template.fields);
        this.calculatedColumns = (template.calculatedColumns ?? []).map(col => ({
            id: col.id || this.createLocalId('calc'),
            label: col.label || '',
            expression: col.expression || '',
        }));
        this.filters = (template.filters ?? []).map(filter => ({
            id: filter.id || this.createLocalId('filter'),
            enabled: filter.enabled !== false,
            joinWith: filter.joinWith === 'OR' ? 'OR' : 'AND',
            group: filter.group || 'A',
            tag: filter.tag || '',
            subfields: filter.subfields || '',
            indicators: filter.indicators || '',
            operator: filter.operator || 'exists',
            value: filter.value || '',
            start: filter.start ?? null,
            end: filter.end ?? null,
            repeatMin: filter.repeatMin ?? null,
            matchMode: filter.matchMode || 'any',
        }));
        this.filterTree = normalizeFilterTree(template.filterTree, this.filters) || legacyFilterTree(this.filters, this.filterGroupsJoin);
        this.showAnalysis = this.comparisonEnabled || this.reportMode !== 'rows';
        this.showAdvanced = this.showCalculated || this.showFilters || this.showAnalysis;
    }
    private applyTemplateFields(fields: string): void {
        this.fieldRows = fields.split('\n').filter(l => l.trim()).map(line => {
            const parts = line.split('$');
            return { tag: parts[0].trim(), subfields: parts.slice(1).join('$') };
        });
    }
    private createLocalId(prefix: string): string {
        return `${prefix}_${Date.now()}_${Math.round(Math.random() * 100000)}`;
    }
    // ── Preview ──────────────────────────────────────────────────────────────
    showPreview = false;
    previewLoading = false;
    previewRows: PreviewRow[] = [];
    previewHeaders: string[] = [];
    previewError = '';
    readonly previewScanLimit = PREVIEW_SCAN_LIMIT;
    previewMode: PreviewMode = 'members';
    previewHasResult = false;
    previewMmsId = '';
    previewScannedCount = 0;
    previewCursor = 0;
    cachedMembers: AlmaSetMember[] = [];
    membersLoaded = false;
    async openPreview(): Promise<void> {
        if (this.busy) return;
        this.previewMode = 'members';
        this.previewCursor = 0;
        await this.loadPreview();
    }
    async switchPreviewMode(mode: PreviewMode): Promise<void> {
        if (this.busy) return;
        this.previewMode = mode;
        this.previewCursor = 0;
        if (mode === 'mms') {
            this.previewRows = [];
            this.previewError = '';
            this.previewHasResult = false;
            return;
        }
        await this.loadPreview();
    }
    async loadPreview(): Promise<void> {
        if (!this.selectedSet || this.busy)
            return;
        if (this.hasPreparedRecords && !this.hasDetectedColumns) {
            await this.detectFields();
            if (this.detectionError) return;
        }
        this.previewError = this.validationError();
        this.showPreview = true;
        if (this.previewError) {
            this.previewRows = [];
            this.previewHasResult = false;
            return;
        }
        this.previewLoading = true;
        this.previewScannedCount = this.previewRejectedFilters = this.previewRejectedEmpty = this.previewFailed = 0;
        let rows: ReportRow[] = [];
        const scannedRecords: MarcRecord[] = [];
        const acceptedRecords: MarcRecord[] = [];
        const contentType = this.selectedSet.contentType;
        const previewHoldings = new Set<string>();
        const scan = async (member: AlmaSetMember) => {
            this.previewScannedCount++;
            try {
                const records = await this.previewMemberRecords(member);
                records.forEach(record => {
                    if (record.holding_id) {
                        const key = record.mms_id + '/' + record.holding_id;
                        if (previewHoldings.has(key)) return;
                        previewHoldings.add(key);
                    }
                    scannedRecords.push(record);
                    const recordSpecs = this.hasDetectedColumns ? this.outputSpecs : this.marc.resolveFieldSpecs(this.parsedSpecs,
                        [...record.controlfields.map(field => field.tag), ...record.datafields.map(field => field.tag)])
                        .filter(spec => this.isDetectedColumnSelected(this.marc.specLabel(spec)));
                    const result = this.processRecord(record, recordSpecs);
                    if (result.reason === 'filter')
                        this.previewRejectedFilters++;
                    else if (result.reason === 'empty')
                        this.previewRejectedEmpty++;
                    else if (result.row) {
                        if (this.previewMode === 'withData' && this.isValuesEmpty(result.row.values)) {
                            this.previewRejectedEmpty++;
                            return;
                        }
                        rows.push(result.row);
                        acceptedRecords.push(record);
                    }
                });
            }
            catch {
                this.previewFailed++;
            }
        };
        try {
            if (this.previewMode === 'mms') {
                const id = this.previewMmsId.trim();
                if (!id)
                    throw new Error(tr("m315"));
                if (contentType === 'IEP' && this.holdingsMode === 'members') {
                    if (id.includes('/bibs/')) await scan({ id, link: id });
                    else {
                        const members = this.membersLoaded ? this.cachedMembers : await this.almaApi.fetchAllMembers(this.selectedSet.id, () => false);
                        this.cachedMembers = members; this.membersLoaded = true;
                        const member = members.find(value => value.id === id || value.holding_id === id);
                        if (!member) throw new Error(tr('m562', { p0: id }));
                        await scan(member);
                    }
                } else await scan(contentType === 'IEP' ? { id, bib_id: id } : { id, mms_id: id });
            }
            else {
                const total = await this.ensurePreviewTotalMembers();
                this.previewCursor = this.previewMode === 'withData' ? 0
                    : Math.min(Math.max(0, this.previewCursor), Math.max(0, Math.floor((total - 1) / PREVIEW_COUNT) * PREVIEW_COUNT));
                let offset = this.previewCursor;
                const limit = this.previewMode === 'withData' ? PREVIEW_SCAN_LIMIT : PREVIEW_COUNT;
                while (this.previewScannedCount < limit && offset < total) {
                    const count = Math.min(25, limit - this.previewScannedCount, total - offset);
                    const page = this.hasPreparedRecords
                        ? { member: this.preparedRecords.members.slice(offset, offset + count) }
                        : await this.almaApi.fetchSetMembersPage(this.selectedSet.id, offset, count);
                    if (!page.member?.length)
                        throw new Error(tr("m316"));
                    for (const member of page.member) {
                        await scan(member);
                        if (this.previewMode === 'withData' && rows.length >= PREVIEW_COUNT)
                            break;
                    }
                    offset += page.member.length;
                    if (this.previewMode === 'withData' && rows.length >= PREVIEW_COUNT)
                        break;
                }
            }
            if (this.hasWildcardFields || this.hasDetectedColumns) {
                const tags = new Set<string>();
                scannedRecords.forEach(record => {
                    record.controlfields.forEach(field => tags.add(field.tag));
                    record.datafields.forEach(field => tags.add(field.tag));
                });
                if (!this.hasDetectedColumns) this.setOutputSpecs(this.marc.resolveFieldSpecs(this.parsedSpecs, [...tags]));
                rows = acceptedRecords.map(record => this.processRecord(record).row).filter((row): row is ReportRow => !!row);
            }
            if (this.reportMode === 'rows') {
                this.previewHeaders = this.rowHeaders;
                this.previewRows = rows.map(row => ({ mms_id: row.mms_id, title: row.title, values: row.values, cells: this.rowCells(row) }));
            }
            else {
                const groups = new Map<string, ValueGroup>();
                rows.forEach(row => accumulateValue(groups, row.values[this.analysisColumn] || '', row.holding_id ? row.mms_id + '/' + row.holding_id : row.mms_id));
                const table = analysisTable(groups, this.reportMode);
                this.previewHeaders = table.headers;
                this.previewRows = table.rows.map(cells => ({ mms_id: '', title: '', values: cells, cells }));
            }
        }
        catch (err: any) {
            this.previewRows = [];
            this.previewError = err.message || String(err);
        }
        finally {
            this.previewHasResult = true;
            this.previewLoading = false;
        }
    }
    private async previewMemberRecords(member: AlmaSetMember): Promise<MarcRecord[]> {
        if (this.hasPreparedRecords) {
            const index = this.preparedRecords.members.findIndex(value =>
                (!!value.id && value.id === member.id) || (!!value.holding_id && value.holding_id === member.holding_id) ||
                (!!value.link && value.link === member.link));
            if (index >= 0) {
                if (this.preparedRecords.failedIndexes.includes(index)) throw new Error(tr('m590'));
                const records = await this.preparedRecords.cache.get(index);
                if (records === null) throw new Error(tr('m590'));
                return records;
            }
        }
        return this.almaApi.fetchMemberRecords(member, this.selectedSet.contentType, this.holdingsMode);
    }
    async loadPreviewFirstRecord(): Promise<void> {
        if (this.busy) return;
        this.previewMode = 'members';
        this.previewCursor = 0;
        await this.loadPreview();
    }
    async loadPreviewPreviousRecord(): Promise<void> {
        if (this.busy || !this.canPreviewPrevious) return;
        this.previewMode = 'members';
        this.previewCursor = Math.max(0, this.previewCursor - PREVIEW_COUNT);
        await this.loadPreview();
    }
    async loadPreviewNextRecord(): Promise<void> {
        if (this.busy || !this.canPreviewNext) return;
        this.previewMode = 'members';
        this.previewCursor += PREVIEW_COUNT;
        await this.loadPreview();
    }
    private async ensurePreviewTotalMembers(): Promise<number> {
        if (this.totalMembers > 0)
            return this.totalMembers;
        if (!this.selectedSet)
            return 0;
        const page = await this.almaApi.fetchSetMembersPage(this.selectedSet.id, 0, 1);
        const total = parseInt(String(page.total_record_count ?? 0), 10);
        this.totalMembers = total;
        this.selectedSet.memberCount = total;
        return total;
    }
    get canPreviewPrevious(): boolean {
        return this.previewMode === 'members' && this.previewCursor > 0;
    }
    get canPreviewNext(): boolean {
        const total = this.totalMembers || this.selectedSet?.memberCount || 0;
        return this.previewMode === 'members' && this.previewCursor + PREVIEW_COUNT < total;
    }
    private toPreviewRow(record: MarcRecord, specs: FieldSpec[], calculatedColumns: CalculatedColumn[], opts: ReportOptions): PreviewRow {
        return {
            mms_id: record.mms_id,
            title: record.title || tr("m318"),
            cells: [],
            values: [
                ...(this.includeNetworkZoneId ? [record.network_zone_mms_id || ''] : []),
                ...this.marc.extractMarcData(record, specs, opts),
                ...this.evaluateCalculatedColumns(record, calculatedColumns, opts),
            ],
        };
    }
    private async fetchPreviewMembers(setId: string): Promise<AlmaSetMember[]> {
        if (this.membersLoaded && this.cachedMembers.length) {
            return this.cachedMembers.slice(0, PREVIEW_COUNT);
        }
        const page = await this.almaApi.fetchSetMembersPage(setId, 0, PREVIEW_COUNT);
        const total = parseInt(String(page.total_record_count ?? 0), 10);
        if (total > 0) {
            this.totalMembers = total;
            if (this.selectedSet)
                this.selectedSet.memberCount = total;
        }
        return page.member ?? [];
    }
    isPreviewRowEmpty(row: PreviewRow): boolean {
        return this.isValuesEmpty(row.values);
    }
    private isValuesEmpty(values: string[]): boolean {
        return !values.some(value => !!value && !!value.trim());
    }
    get previewTitle(): string { return tr('m116'); }
    get previewRange(): string {
        return tr('m613', {
            p0: (this.previewScannedCount ? this.previewCursor + 1 : 0).toLocaleString(this.i18n.locale),
            p1: (this.previewCursor + this.previewScannedCount).toLocaleString(this.i18n.locale),
            p2: this.totalMembers.toLocaleString(this.i18n.locale),
        });
    }
    closePreview(): void { this.showPreview = false; }
    // ── Generation ────────────────────────────────────────────────────────────
    generating = false;
    cancelled = false;
    generatedFiles: GeneratedFile[] = [];
    generationSummary: ReportGenerationSummary | null = null;
    generationErrors: ReportError[] = [];
    progress = 0;
    progressText = '';
    statusText = '';
    phaseText = '';
    phaseDetailText = '';
    startTime = 0;
    elapsedMs = 0;
    memberPhaseMs = 0;
    marcPhaseMs = 0;
    filePhaseMs = 0;
    sftpPhaseMs = 0;
    private timerHandle: any = null;
    logLines: string[] = [];
    get logText(): string { return this.logLines.join('\n'); }
    clearLog(): void { this.logLines = []; }
    private log(msg: string): void { this.logLines.push(msg); }
    hasSftpConfig = false;
    sftpUploading = false;
    streamUploadMode = false;
    streamUploadedCount = 0;
    streamUploadErrorCount = 0;
    retryingSftp = false;
    sftpFiles: any[] = [];
    sftpDirectory = '';
    showSftpSection = false;
    resumeCheckpoint: GenerationCheckpoint | null = null;
    readonly CONTENT_TYPES = CONTENT_TYPES;
    private appConfig: AppConfig = {};
    constructor(private alert: AlertService, private almaApi: AlmaApiService, public marc: MarcService, private sftp: SftpService, private zip: ZipService, private appConfigService: AppConfigService, public i18n: I18nService = new I18nService()) { }
    ngOnInit(): void {
        void this.loadAppConfig();
        void this.loadSets();
    }
    ngOnDestroy(): void { this.cancelled = true; this.stopTimer(); void this.releasePreparedRecords(); }
    // ── Config ───────────────────────────────────────────────────────────────
    private async loadAppConfig(): Promise<void> {
        try { this.appConfig = await this.appConfigService.load(); }
        catch (error) { this.appConfig = this.appConfigService.loadFallback(); this.alert.error((error as Error).message || tr('m633')); }
        this.applySavedReportOptions();
        this.checkSftpConfig();
        this.loadCustomTemplates();
    }
    private loadConfig(): AppConfig {
        return this.appConfig && Object.keys(this.appConfig).length
            ? this.appConfig
            : this.appConfigService.loadFallback();
    }
    private loadCustomTemplates(): void {
        const cfg = this.loadConfig();
        this.customTemplates = Array.isArray(cfg.reportTemplates)
            ? cfg.reportTemplates
                .filter(t => t && t.title && (t.fields || t.calculatedColumns?.length || t.options?.includeLeader || t.options?.includeNetworkZoneId || t.options?.comparisonEnabled))
                .map(t => ({
                id: String(t.id),
                title: String(t.title),
                description: String(t.description || ''),
                excludedFields: [...(t.excludedFields || [])],
                fields: String(t.fields || ''),
                contentType: templateType(t),
                filterTree: t.filterTree,
                options: t.options,
                calculatedColumns: Array.isArray(t.calculatedColumns) ? t.calculatedColumns : [],
                filters: Array.isArray(t.filters) ? t.filters : [],
            }))
            : [];
    }
    private checkSftpConfig(): void {
        const c = this.loadConfig();
        this.hasSftpConfig = !!(c.sftpHost && c.sftpUsername && c.sftpBackendUrl && (c.sftpPassword || c.sftpPrivateKey));
    }
    private applySavedReportOptions(): void {
        const defaults = this.loadConfig().reportDefaults;
        if (!defaults)
            return;
        this.applyReportDefaults(defaults);
    }
    private async persistReportOptions(): Promise<void> {
        this.appConfig = {
            ...this.loadConfig(),
            reportDefaults: { ...this.reportDefaults(), holdingsMode: 'members' },
        };
        await this.appConfigService.save(this.appConfig).catch(() => undefined);
    }
    // ── Timer ────────────────────────────────────────────────────────────────
    private startTimer(): void {
        this.startTime = Date.now();
        this.elapsedMs = 0;
        this.timerHandle = setInterval(() => { this.elapsedMs = Date.now() - this.startTime; }, 500);
    }
    private stopTimer(): void {
        if (this.timerHandle) {
            clearInterval(this.timerHandle);
            this.timerHandle = null;
        }
        this.elapsedMs = Date.now() - this.startTime;
    }
    get elapsedFormatted(): string { return formatDuration(this.elapsedMs); }
    // ── Sets ─────────────────────────────────────────────────────────────────
    async loadSets(): Promise<void> {
        this.loading = true;
        try {
            this.sets = await this.almaApi.fetchAllSets();
            this.currentPage = 1;
            this.applyFilters();
        }
        catch (err: any) {
            this.alert.error(tr("m323") + " " + (err.message || err));
        }
        finally {
            this.loading = false;
        }
    }
    applyFilters(): void {
        const q = this.searchQuery.toLowerCase();
        this.filteredSets = this.sets.filter(s => {
            if (q && !s.name.toLowerCase().includes(q) &&
                !s.id.toLowerCase().includes(q) &&
                !(s.description ?? '').toLowerCase().includes(q))
                return false;
            if (this.typeFilter && s.type !== this.typeFilter)
                return false;
            if (this.contentFilter && s.contentType !== this.contentFilter)
                return false;
            return true;
        });
        if (this.currentPage > this.totalPages)
            this.currentPage = 1;
    }
    get totalPages(): number { return Math.max(1, Math.ceil(this.filteredSets.length / PAGE_SIZE)); }
    get pageItems(): AlmaSet[] {
        return this.filteredSets.slice((this.currentPage - 1) * PAGE_SIZE, this.currentPage * PAGE_SIZE);
    }
    prevPage(): void { if (this.currentPage > 1)
        this.currentPage--; }
    nextPage(): void { if (this.currentPage < this.totalPages)
        this.currentPage++; }
    selectSet(setId: string): void {
        if (this.busy)
            return;
        this.workflowStep = 'report';
        const found = this.sets.find(s => s.id === setId);
        if (!found)
            return;
        const previousType = this.selectedSet?.contentType;
        void this.releasePreparedRecords();
        this.detectionKey = '';
        this.detectedColumns = [];
        this.detectionError = '';
        this.selectedSet = found;
        this.holdingsMode = 'members';
        if (previousType !== found.contentType) {
            this.calculatedColumns = [];
            this.filters = [];
            this.filterTree = null;
            this.comparisonEnabled = false;
            this.reportMode = 'rows';
            this.analysisColumn = 0;
            const institution = this.loadConfig().institutionalTemplates;
            if (institution) {
                const template = this.visibleInstitutionalTemplates[0];
                if (template) this.applyCustomTemplate(template);
                else { this.fieldRows = [{ tag: '', subfields: '' }]; this.templateReference = null; }
            } else this.applyPreset(found.contentType === 'IEP' ? 'holdings' : found.contentType === 'AUTH' ? 'authority' : 'basic');
        }
        this.choosingSet = false;
        this.totalMembers = found.memberCount;
        this.membersLoaded = false;
        this.cachedMembers = [];
        this.generatedFiles = [];
        this.generationSummary = null;
        this.generationErrors = [];
        this.logLines = [];
        this.showPreview = false;
        this.previewCursor = 0;
        void this.loadCheckpointForSelectedSet();
        if (!found.memberCount) {
            this.almaApi.fetchSetMembersPage(found.id, 0, 1).then(d => {
                const t = parseInt(String(d.total_record_count ?? 0), 10);
                if (this.selectedSet?.id === found.id)
                    this.totalMembers = t;
                found.memberCount = t;
            }).catch(() => { });
        }
    }
    getContentTypeLabel(ct: string): string { return tr(CONTENT_TYPES[ct]?.label ?? ct); }
    get lastLogLine(): string { return this.logLines[this.logLines.length - 1] ?? ''; }
    get requiresSftpForLargeSet(): boolean {
        const count = this.totalMembers || this.selectedSet?.memberCount || 0;
        return this.requiresSftpForLargeCount(count);
    }
    private get detectionMemberCount(): number {
        return Math.max(this.totalMembers || this.selectedSet?.memberCount || 0,
            this.hasPreparedRecords ? this.preparedRecords.members.length : 0);
    }
    get detectionBlocked(): boolean { return this.detectionMemberCount > DETECTION_LIMIT; }
    get detectionAdvice(): string {
        const count = this.detectionMemberCount;
        const params = { p0: count.toLocaleString(this.i18n.locale), p1: DETECTION_LIMIT.toLocaleString(this.i18n.locale) };
        if (count > DETECTION_LIMIT) return tr('m596', params);
        if (count > WARN_LONG_RUN_THRESHOLD) return tr('m598', params);
        if (count > RECOMMEND_SFTP_THRESHOLD) return tr('m597', params);
        return '';
    }
    private assertDetectionSize(count: number): void {
        if (count > DETECTION_LIMIT)
            throw new Error(tr('m596', { p0: count.toLocaleString(this.i18n.locale), p1: DETECTION_LIMIT.toLocaleString(this.i18n.locale) }));
    }
    get volumeAdvice(): string {
        const count = this.totalMembers || this.selectedSet?.memberCount || 0;
        if (!count)
            return '';
        if (count > LARGE_SET_SFTP_THRESHOLD)
            return this.largeSetSftpMessage(count);
        if (count > WARN_LONG_RUN_THRESHOLD) {
            return tr("m324", { p0: count.toLocaleString(this.i18n.locale), p1: this.estimatedDurationForCount(count) });
        }
        if (count > RECOMMEND_SFTP_THRESHOLD) {
            return tr("m325", { p0: count.toLocaleString(this.i18n.locale), p1: this.estimatedDurationForCount(count) });
        }
        return '';
    }
    get hasResumeCheckpoint(): boolean {
        return !!this.resumeCheckpoint && !!this.selectedSet && this.resumeCheckpoint.setId === this.selectedSet.id;
    }
    // ── Options ──────────────────────────────────────────────────────────────
    private buildOpts(): ReportOptions {
        return {
            includeIndicators: this.includeIndicators,
            subfieldSep: this.subfieldSep || ' ',
            multiSep: this.multiSep || ';',
        };
    }
    private requiresSftpForLargeCount(count: number): boolean {
        return count > LARGE_SET_SFTP_THRESHOLD;
    }
    private largeSetSftpMessage(count: number): string {
        return tr("m326", { p0: count.toLocaleString(this.i18n.locale), p1: LARGE_SET_SFTP_THRESHOLD.toLocaleString(this.i18n.locale) });
    }
    private estimatedDurationForCount(count: number): string {
        const conservativeRecordsPerSecond = 18;
        return formatDuration((count / conservativeRecordsPerSecond) * 1000);
    }
    private formatFileTimestamp(date = new Date()): string {
        const pad = (n: number) => String(n).padStart(2, '0');
        return [
            date.getFullYear(),
            pad(date.getMonth() + 1),
            pad(date.getDate()),
        ].join('-') + '_' + [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join('');
    }
    private async loadCheckpointForSelectedSet(): Promise<void> {
        this.resumeCheckpoint = null;
        const setId = this.selectedSet?.id;
        if (!setId)
            return;
        try {
            const checkpoint = await readCheckpoint<GenerationCheckpoint>();
            if (this.selectedSet?.id !== setId || this.generating)
                return;
            this.resumeCheckpoint = checkpoint && checkpoint.version === 2 && Array.isArray(checkpoint.members) &&
                checkpoint.template && checkpoint.setId === setId ? checkpoint : null;
        }
        catch (err: any) {
            this.alert.error(err.message || String(err));
        }
    }
    private async saveCheckpoint(checkpoint: GenerationCheckpoint): Promise<void> {
        const snapshot = JSON.parse(JSON.stringify(checkpoint));
        await writeCheckpoint(snapshot);
        this.resumeCheckpoint = snapshot;
    }
    private async clearCheckpoint(): Promise<void> {
        const cacheId = this.resumeCheckpoint?.recordCacheId;
        await deleteCheckpoint();
        this.resumeCheckpoint = null;
        if (cacheId && cacheId !== this.preparedRecords?.cache.id) {
            const cache = await MarcRecordCache.open(cacheId).catch(() => null);
            await cache?.remove().catch(() => undefined);
        }
    }
    async clearResumeCheckpoint(): Promise<void> {
        if (this.busy)
            return;
        try {
            await this.clearCheckpoint();
            this.alert.info(tr("m327"));
        }
        catch (err: any) {
            this.alert.error(err.message || String(err));
        }
    }
    private buildRecordIndex(record: MarcRecord): MarcRecordIndex {
        const datafields: Record<string, MarcDatafield[]> = {};
        const controlfields: Record<string, string[]> = {};
        record.datafields.forEach(field => {
            if (!datafields[field.tag])
                datafields[field.tag] = [];
            datafields[field.tag].push(field);
        });
        record.controlfields.forEach(field => {
            if (!controlfields[field.tag])
                controlfields[field.tag] = [];
            if (field.value)
                controlfields[field.tag].push(field.value);
        });
        return { datafields, controlfields };
    }
    private extractMarcDataFromIndex(index: MarcRecordIndex, specs: FieldSpec[], opts: ReportOptions): string[] {
        const resolved = specs.some(spec => spec.tag.includes('?'))
            ? this.marc.resolveFieldSpecs(specs, [...Object.keys(index.controlfields), ...Object.keys(index.datafields)]) : specs;
        return resolved.map(spec => this.extractSpecFromIndex(index, spec, opts));
    }
    private extractSpecFromIndex(index: MarcRecordIndex, spec: FieldSpec, opts: ReportOptions): string {
        if (this.marc.isControlFieldTag(spec.tag)) {
            return (index.controlfields[spec.tag] ?? [])
                .map(value => value.trim())
                .filter(value => value.length > 0)
                .join(opts.multiSep);
        }
        const occurrences = (index.datafields[spec.tag] ?? [])
            .map(field => this.extractDatafieldValue(field, spec, opts))
            .filter(value => value.length > 0);
        return occurrences.join(opts.multiSep);
    }
    private extractDatafieldValue(field: MarcDatafield, spec: FieldSpec, opts: ReportOptions): string {
        const parts: string[] = [];
        if (spec.subfields !== null) {
            spec.subfields.forEach(code => {
                field.subfield
                    .filter(sf => sf.code === code && sf.value.trim())
                    .forEach(sf => parts.push(sf.value.trim()));
            });
            return parts.join(opts.subfieldSep);
        }
        if (opts.includeIndicators) {
            const ind1 = (field.ind1 ?? ' ').replace(/\\/g, ' ');
            const ind2 = (field.ind2 ?? ' ').replace(/\\/g, ' ');
            if (ind1.trim() || ind2.trim())
                parts.push(`^${ind1}${ind2}`);
        }
        field.subfield
            .filter(sf => sf.value.trim())
            .forEach(sf => parts.push(`$${sf.code}${sf.value.trim()}`));
        return parts.join(opts.subfieldSep);
    }
    private evaluateCalculatedColumns(record: MarcRecord, columns: CalculatedColumn[], opts: ReportOptions, index?: MarcRecordIndex): string[] {
        const recordIndex = index ?? this.buildRecordIndex(record);
        return columns.map(col => this.evaluateCalculatedExpression(record, recordIndex, col.expression, opts));
    }
    private evaluateCalculatedExpression(record: MarcRecord, index: MarcRecordIndex, expression: string, opts: ReportOptions): string {
        const fallbackParts = this.splitOutsideQuotes(expression, 'or');
        for (const part of fallbackParts) {
            const value = this.evaluateConcatExpression(record, index, part, opts);
            if (value.trim())
                return value;
        }
        return '';
    }
    private evaluateConcatExpression(record: MarcRecord, index: MarcRecordIndex, expression: string, opts: ReportOptions): string {
        return this.splitOutsideQuotes(expression, '+')
            .map(part => this.evaluateCalculatedTerm(record, index, part, opts))
            .join('');
    }
    private evaluateCalculatedTerm(record: MarcRecord, index: MarcRecordIndex, rawTerm: string, opts: ReportOptions): string {
        const term = rawTerm.trim();
        if (!term)
            return '';
        const quoted = term.match(/^(['"])([\s\S]*)\1$/);
        if (quoted) {
            return quoted[2]
                .replace(/\\n/g, '\n')
                .replace(/\\"/g, '"')
                .replace(/\\'/g, "'");
        }
        const controlSlice = term.match(/^(\d{3})\[(\d+)(?:-(\d+))?\]$/);
        if (controlSlice) {
            const tag = controlSlice[1];
            const start = Number(controlSlice[2]);
            const end = Number(controlSlice[3] ?? controlSlice[2]);
            return this.extractControlField(record, tag, start, end, index);
        }
        const fieldRef = term.match(/^(\d{3})(?:\$?([a-z0-9](?:\$?[a-z0-9])*))?$/i);
        if (!fieldRef)
            return '';
        const tag = fieldRef[1];
        const subfields = this.marc.isControlFieldTag(tag)
            ? null
            : this.parseSubfieldCodes(fieldRef[2] || '');
        return this.extractMarcDataFromIndex(index, [{
                tag,
                subfields: subfields && subfields.length ? subfields : null,
            }], opts)[0] || '';
    }
    private splitOutsideQuotes(expression: string, separator: '+' | 'or'): string[] {
        const parts: string[] = [];
        let current = '';
        let quote = '';
        for (let i = 0; i < expression.length; i++) {
            const ch = expression[i];
            const prev = i > 0 ? expression[i - 1] : '';
            if ((ch === '"' || ch === "'") && prev !== '\\') {
                quote = quote === ch ? '' : (quote ? quote : ch);
                current += ch;
                continue;
            }
            if (!quote && separator === '+' && ch === '+') {
                parts.push(current.trim());
                current = '';
                continue;
            }
            if (!quote && separator === 'or' && expression.slice(i, i + 2).toLowerCase() === 'or') {
                const before = i === 0 || /\s/.test(expression[i - 1]);
                const after = i + 2 >= expression.length || /\s/.test(expression[i + 2]);
                if (before && after) {
                    parts.push(current.trim());
                    current = '';
                    i++;
                    continue;
                }
            }
            current += ch;
        }
        parts.push(current.trim());
        return parts;
    }
    private parseSubfieldCodes(raw: string): string[] {
        const clean = (raw || '').trim().replace(/\s+/g, '').toLowerCase();
        if (!clean)
            return [];
        const parts = clean.includes('$')
            ? clean.split('$')
            : clean.split('');
        return parts
            .map(part => part.replace(/^\$/, '').trim())
            .filter(part => /^[a-z0-9]$/.test(part));
    }
    private extractControlField(record: MarcRecord, tag: string, start?: number, end?: number, index?: MarcRecordIndex): string {
        const rawValues = index ? (index.controlfields[tag] ?? []) : record.controlfields
            .filter(field => field.tag === tag && field.value)
            .map(field => field.value);
        const values = rawValues
            .map(rawValue => {
            const value = rawValue;
            if (start === undefined || end === undefined || Number.isNaN(start) || Number.isNaN(end))
                return value;
            const from = Math.max(0, Math.min(start, end));
            const to = Math.max(0, Math.max(start, end));
            return value.substring(from, to + 1);
        })
            .filter(value => value.length > 0);
        return values.join(this.multiSep || ';');
    }
    private recordMatchesFilters(record: MarcRecord, filters: MarcFilter[], opts: ReportOptions, index: MarcRecordIndex): boolean {
        if (!filters.length) return true;
        const tree = normalizeFilterTree(this.filterTree, this.filters) || legacyFilterTree(this.filters, this.filterGroupsJoin);
        return evaluateFilterTree(tree, filters, filter => this.recordMatchesFilter(record, filter, opts, index));
    }

    private recordMatchesFilter(record: MarcRecord, filter: MarcFilter, opts: ReportOptions, index: MarcRecordIndex): boolean {
        const exists = this.filterFieldExists(record, filter, index);
        if (filter.operator === 'exists')
            return exists;
        if (filter.operator === 'not_exists')
            return !exists;
        if (filter.repeatMin && !exists)
            return false;
        const tag = filter.tag.trim();
        const mode = filter.matchMode || 'any';
        const values = mode === 'joined'
            ? [this.extractFilterValue(record, filter, opts, index)]
            : this.marc.isControlFieldTag(tag)
                ? (index.controlfields[tag] || []).map(value => this.extractFilterValue(record, filter, opts, { datafields: {}, controlfields: { [tag]: [value] } }))
                : (index.datafields[tag] || []).filter(field => this.indicatorsMatch(field, filter.indicators))
                    .map(field => this.extractDatafieldValue(field, { tag, subfields: this.parseSubfieldCodes(filter.subfields).length ? this.parseSubfieldCodes(filter.subfields) : null }, opts));
        const needle = filter.value.trim().toLowerCase();
        const choices = this.splitFilterValues(filter.value).map(value => value.toLowerCase());
        const negative = ['not_contains', 'not_equals', 'not_in'].includes(filter.operator);
        const matches = (raw: string): boolean => {
            const value = raw.toLowerCase();
            if (filter.operator === 'contains' || filter.operator === 'not_contains')
                return value.includes(needle);
            if (filter.operator === 'equals' || filter.operator === 'not_equals')
                return value === needle;
            return choices.includes(value);
        };
        // Negative predicates negate the selected quantifier: "any equals" / "none equals".
        const positive = mode === 'all' ? values.length > 0 && values.every(matches) : values.some(matches);
        return negative ? !positive : positive;
    }
    private filterFieldExists(record: MarcRecord, filter: MarcFilter, index: MarcRecordIndex): boolean {
        const tag = filter.tag.trim();
        if (this.marc.isControlFieldTag(tag)) {
            const count = (index.controlfields[tag] ?? []).length;
            return filter.repeatMin ? count >= Number(filter.repeatMin) : count > 0;
        }
        const subfields = this.parseSubfieldCodes(filter.subfields);
        const matching = (index.datafields[tag] ?? [])
            .filter(field => this.indicatorsMatch(field, filter.indicators))
            .filter(field => {
            if (!subfields.length)
                return true;
            return field.subfield.some(sf => subfields.includes(sf.code) && !!sf.value.trim());
        });
        return filter.repeatMin ? matching.length >= Number(filter.repeatMin) : matching.length > 0;
    }
    private splitFilterValues(value: string): string[] {
        return value
            .split(/[;,]/)
            .map(part => part.trim())
            .filter(part => part.length > 0);
    }
    private extractFilterValue(record: MarcRecord, filter: MarcFilter, opts: ReportOptions, index: MarcRecordIndex): string {
        const tag = filter.tag.trim();
        if (this.marc.isControlFieldTag(tag)) {
            const start = filter.start === null || filter.start === undefined ? undefined : Number(filter.start);
            const end = filter.end === null || filter.end === undefined ? undefined : Number(filter.end);
            return this.extractControlField(record, tag, start, end, index);
        }
        const matching = (index.datafields[tag] ?? []).filter(field => this.indicatorsMatch(field, filter.indicators));
        if (!matching.length)
            return '';
        const subfields = this.parseSubfieldCodes(filter.subfields);
        const spec: FieldSpec = { tag, subfields: subfields.length ? subfields : null };
        return matching
            .map(field => this.extractDatafieldValue(field, spec, opts))
            .filter(value => value.length > 0)
            .join(opts.multiSep);
    }
    private indicatorsMatch(field: MarcDatafield, rawIndicators: string): boolean {
        const expected = rawIndicators.trim();
        if (!expected)
            return true;
        const normalizedExpected = expected.replace(/[#_]/g, ' ').padEnd(2, ' ').slice(0, 2);
        const actual = `${field.ind1 ?? ' '}${field.ind2 ?? ' '}`.replace(/\\/g, ' ').padEnd(2, ' ').slice(0, 2);
        return actual === normalizedExpected;
    }
    private buildMarcStats(labels: string[], counts: number[], total: number): MarcStat[] {
        return labels.map((label, i) => {
            const matched = counts[i] ?? 0;
            return {
                label,
                matched,
                total,
                percent: total > 0 ? Math.round((matched / total) * 1000) / 10 : 0,
            };
        });
    }
    // ── Generation ────────────────────────────────────────────────────────────
    private destinationKey(cfg: AppConfig): string {
        return JSON.stringify([cfg.sftpBackendUrl, cfg.sftpHost, cfg.sftpPort || 22, cfg.sftpUsername, cfg.sftpPath || '/']);
    }
    private async fetchPreparedRecords(members: AlmaSetMember[]): Promise<PreparedRecords> {
        this.assertDetectionSize(members.length);
        if (this.preparedRecords && !this.hasPreparedRecords) await this.releasePreparedRecords();
        const recovery = await readCheckpoint<{ recordCacheId?: string }>().catch(() => null);
        const keep = [recovery?.recordCacheId, this.preparedRecords?.cache.id].filter((id): id is string => !!id);
        const cache = await MarcRecordCache.create(keep);
        const prepared: PreparedRecords = { scope: this.recordScope, members, cache, failedIndexes: [], errors: [], createdAt: Date.now() };
        let cachedRecords = 0;
        try {
            for (let offset = 0; offset < members.length; offset += PAGE_SIZE) {
                if (this.cancelled) throw new Error(tr('m334'));
                this.phaseText = tr('m565');
                let preparationError: Error | null = null;
                const results = await orderedMap(members.slice(offset, offset + PAGE_SIZE), WORKER_COUNT, async (member, index) => {
                    if (this.cancelled || preparationError) return null;
                    let records: MarcRecord[] = [];
                    let error = '';
                    try { records = await this.almaApi.fetchMemberRecords(member, this.selectedSet.contentType, this.holdingsMode); }
                    catch (err: any) { error = err.message || String(err); }
                    if (this.cancelled || preparationError) return null;
                    if (cachedRecords + records.length > DETECTION_LIMIT) {
                        preparationError = new Error(tr('m599', { p0: DETECTION_LIMIT.toLocaleString(this.i18n.locale) }));
                        return null;
                    }
                    cachedRecords += records.length;
                    // A storage failure aborts discovery; it must never be mistaken for a failed Alma member.
                    try { await cache.put(offset + index, records); }
                    catch (error) { preparationError = error as Error; return null; }
                    return { member, index: offset + index, error };
                });
                if (preparationError) throw preparationError;
                results.forEach(result => {
                    if (!result?.error) return;
                    prepared.failedIndexes.push(result.index);
                    prepared.errors.push({ memberId: this.memberDisplayId(result.member), member: result.member,
                        recordType: this.getContentTypeLabel(this.selectedSet.contentType), message: result.error });
                });
                this.detectionProgress = this.progressText = tr('m333', { p0: Math.min(offset + PAGE_SIZE, members.length), p1: members.length });
            }
            if (this.cancelled) throw new Error(tr('m334'));
            return prepared;
        } catch (error) {
            await cache.remove().catch(() => undefined);
            throw error;
        }
    }
    private async analysePreparedRecords(prepared: PreparedRecords, publish = true): Promise<FieldSpec[]> {
        this.assertDetectionSize(prepared.members.length);
        const tags = new Set<string>();
        const seen = new Set<string>();
        const coverage = new Map<string, { matched: number; sample: string }>();
        for (let offset = 0; offset < prepared.members.length; offset += PAGE_SIZE) {
            if (this.cancelled) throw new Error(tr('m334'));
            const batches = await orderedMap(prepared.members.slice(offset, offset + PAGE_SIZE), WORKER_COUNT,
                (_, index) => prepared.cache.get(offset + index));
            for (const records of batches) {
                if (records === null) throw new Error(tr('m590'));
                for (const record of records) {
                    const key = record.rec_type + ':' + record.mms_id + '/' + (record.holding_id || '');
                    if (seen.has(key)) continue;
                    seen.add(key);
                    const recordTags = [...record.controlfields.map(field => field.tag), ...record.datafields.map(field => field.tag)];
                    recordTags.forEach(tag => tags.add(tag));
                    const specs = this.marc.resolveFieldSpecs(this.parsedSpecs, recordTags);
                    this.marc.extractMarcData(record, specs, this.buildOpts()).forEach((value, index) => {
                        const label = this.marc.specLabel(specs[index]);
                        const current = coverage.get(label) || { matched: 0, sample: '' };
                        if (value.trim()) {
                            current.matched++;
                            if (!current.sample) current.sample = value.length > 180 ? value.slice(0, 180) + '…' : value;
                        }
                        coverage.set(label, current);
                    });
                }
            }
        }
        const specs = this.marc.resolveFieldSpecs(this.parsedSpecs, [...tags]);
        if (publish) {
            this.detectedRecordCount = seen.size;
            this.detectedColumns = specs.map(spec => ({ spec, label: this.marc.specLabel(spec), ...(coverage.get(this.marc.specLabel(spec)) || { matched: 0, sample: '' }) }));
            this.detectionKey = this.fieldSchemaKey;
        }
        return specs;
    }
    async detectFields(refresh = false): Promise<void> {
        if (!this.selectedSet || this.busy || !this.parsedSpecs.length) return;
        if (this.detectionBlocked) { this.detectionError = this.detectionAdvice; return; }
        const invalid = this.fieldRows.findIndex((_, index) => !!this.fieldRowMessage(index));
        if (invalid >= 0) { this.detectionError = this.fieldRowMessage(invalid); return; }
        this.detectingFields = true;
        this.cancelled = false;
        this.detectionError = '';
        this.detectionProgress = tr('m565');
        try {
            if (refresh || !this.hasPreparedRecords) {
                const members = await this.almaApi.fetchAllMembers(this.selectedSet.id, () => this.cancelled, (count, total) => {
                    this.totalMembers = total;
                    this.assertDetectionSize(total);
                    this.detectionProgress = tr('m333', { p0: count, p1: total });
                });
                if (this.cancelled) throw new Error(tr('m334'));
                this.totalMembers = members.length;
                this.assertDetectionSize(members.length);
                const prepared = await this.fetchPreparedRecords(members);
                await this.releasePreparedRecords();
                this.preparedRecords = prepared;
                this.detectionKey = '';
                this.cachedMembers = members;
                this.membersLoaded = true;
                this.totalMembers = members.length;
            }
            const specs = await this.analysePreparedRecords(this.preparedRecords);
            try { this.setOutputSpecs(specs); }
            catch (error) {
                if ((error as Error).message !== tr('m568')) throw error;
                this.analysisColumn = -1;
                this.analysisField = undefined;
            }
        } catch (error) {
            this.detectionError = (error as Error).message || String(error);
        } finally {
            this.detectingFields = false;
        }
    }
    private async releasePreparedRecords(): Promise<void> {
        const prepared = this.preparedRecords;
        this.preparedRecords = null;
        if (!prepared) return;
        if (this.resumeCheckpoint?.recordCacheId === prepared.cache.id) prepared.cache.close();
        else await prepared.cache.remove().catch(() => undefined);
    }
    async clearDetectedFields(): Promise<void> {
        if (this.busy) return;
        await this.releasePreparedRecords();
        this.detectedColumns = [];
        this.detectionKey = '';
        this.resolvedFieldSpecs = null;
        this.detectionError = '';
    }
    async retryFailedRecords(): Promise<void> {
        if (this.busy)
            return;
        const members = this.generationErrors.map(error => error.member).filter((member): member is AlmaSetMember => !!member);
        if (!members.length || !this.lastRunTemplate)
            return;
        this.retryMembers = members;
        this.retryTemplate = this.lastRunTemplate;
        await this.generateReport(false);
    }
    async generateReport(uploadDuringGeneration = false, resumeFromCheckpoint = false): Promise<void> {
        if (this.busy || !this.selectedSet)
            return;
        const cfg = this.loadConfig();
        const checkpoint = resumeFromCheckpoint ? this.resumeCheckpoint : null;
        if (resumeFromCheckpoint && (!checkpoint || checkpoint.version !== 2)) {
            this.alert.error(tr("m328"));
            return;
        }
        if (checkpoint && checkpoint.destination !== this.destinationKey(cfg)) {
            this.alert.error(tr("m329"));
            return;
        }
        const retryMembers = this.retryMembers;
        const retryTemplate = this.retryTemplate;
        this.retryMembers = null;
        this.retryTemplate = null;
        if (checkpoint) {
            this.applyCustomTemplate(checkpoint.template);
            this.reportName = checkpoint.reportName;
            if (checkpoint.outputSpecs) this.setOutputSpecs(checkpoint.outputSpecs, false);
            else if (this.parsedSpecs.some(spec => spec.tag.includes('?'))) {
                this.alert.error(tr('m569'));
                return;
            }
        }
        if (retryTemplate) {
            this.applyCustomTemplate(retryTemplate);
            // An aggregate over failed members is a partial result, never a replacement for the full analysis.
            this.reportMode = 'rows';
            this.reportName = retryTemplate.title + '_recuperats';
        }
        if (!checkpoint && !retryMembers && (this.hasWildcardFields || this.hasPreparedRecords) && this.detectionBlocked) {
            this.alert.error(this.detectionAdvice);
            return;
        }
        const error = this.validationError();
        if (error) {
            this.alert.error(error);
            return;
        }
        if (uploadDuringGeneration && !this.hasSftpConfig) {
            this.alert.error(this.isAdmin ? tr("m330") : tr("m635"));
            return;
        }
        if (this.requiresSftpForLargeSet && !retryMembers && (!uploadDuringGeneration || !this.hasSftpConfig)) {
            this.alert.error(this.largeSetSftpMessage(this.totalMembers));
            return;
        }
        this.lastRunTemplate = this.captureTemplate();
        this.generating = true;
        this.workflowStep = 'results';
        this.cancelled = false;
        this.streamUploadMode = uploadDuringGeneration;
        this.sftpUploading = uploadDuringGeneration;
        if (!retryMembers)
            this.generatedFiles = [];
        this.generationErrors = checkpoint ? [...checkpoint.errors] : [];
        this.generationSummary = null;
        this.logLines = [];
        this.progress = 0;
        this.streamUploadedCount = this.streamUploadErrorCount = 0;
        this.memberPhaseMs = this.marcPhaseMs = this.filePhaseMs = this.sftpPhaseMs = 0;
        this.activeRunId = checkpoint?.runId || this.formatFileTimestamp() + '_' + Math.random().toString(36).slice(2, 8);
        this.activePart = checkpoint?.nextPart || 1;
        this.startTimer();
        const counts = checkpoint ? { ...checkpoint.counters, statCounts: [...checkpoint.counters.statCounts], holdingKeys: [...(checkpoint.counters.holdingKeys || [])] } : {
            holdingKeys: [] as string[],
            processed: 0, written: 0, skipped: 0, filtered: 0, files: 0, statsTotal: 0,
            statCounts: [...(this.includeNetworkZoneId ? ['NZ_MMS_ID'] : []), ...this.valueHeaders].map(() => 0),
        };
        const seenHoldings = new Set<string>(counts.holdingKeys);
        const groups = new Map<string, ValueGroup>((checkpoint?.groups || []).map(group => [group.value, { ...group, ids: [...group.ids] }]));
        let members: AlmaSetMember[] = [];
        let expected = checkpoint?.totalMembers || this.totalMembers || this.selectedSet.memberCount;
        let completed = checkpoint?.nextIndex || 0;
        let complete = false;
        let analysisOffset = checkpoint?.analysisOffset || 0;
        let discoveryFailedIndexes = checkpoint?.discoveryFailedIndexes || [];
        let recordCache: MarcRecordCache | null = null;
        const batchSize = Math.max(10, Math.min(MAX_ROWS_PER_FILE, Math.floor(Number(this.maxRowsPerFile) || DEFAULT_BATCH)));
        const name = (this.reportName || 'informe').replace(/[^a-zA-Z0-9_\-]/g, '_');
        const save = () => this.saveCheckpoint({
            version: 2, analysisOffset, runId: this.activeRunId, members, template: this.lastRunTemplate,
            destination: this.destinationKey(cfg), nextPart: this.activePart,
            errors: this.generationErrors, groups: Array.from(groups.values()), counters: { ...counts, statCounts: [...counts.statCounts] },
            setId: this.selectedSet.id, setName: this.selectedSet.name, contentType: this.selectedSet.contentType,
            nextIndex: completed, totalMembers: members.length, reportName: this.reportName,
            uploadDuringGeneration, updatedAt: new Date().toISOString(),
            outputSpecs: this.outputSpecs, discoveryFailedIndexes,
            recordCacheId: recordCache?.id,
        });
        const deliver = async (file: GeneratedFile) => {
            if (!uploadDuringGeneration)
                return;
            await this.uploadGeneratedFileDuringGeneration(file, cfg);
            if (!file.uploaded)
                throw new Error(tr("m331"));
        };
        try {
            await this.persistReportOptions();
            this.phaseText = tr("m332");
            const memberStart = Date.now();
            if (checkpoint)
                members = checkpoint.members;
            else if (retryMembers) {
                members = retryMembers;
                expected = members.length;
            }
            else if (this.hasPreparedRecords) {
                members = this.preparedRecords.members;
                expected = members.length;
            }
            else {
                members = await this.almaApi.fetchAllMembers(this.selectedSet.id, () => this.cancelled, (count, total) => {
                    expected = total;
                    this.totalMembers = total;
                    if (this.requiresSftpForLargeCount(total) && (!uploadDuringGeneration || !this.hasSftpConfig))
                        throw new Error(this.largeSetSftpMessage(total));
                    if (this.hasWildcardFields || this.hasPreparedRecords) {
                        this.assertDetectionSize(total);
                    }
                    this.progress = total ? Math.round(count / total * 20) : 0;
                    this.progressText = tr("m333", { p0: count, p1: total });
                });
            }
            this.memberPhaseMs = Date.now() - memberStart;
            if (this.cancelled)
                throw new Error(tr("m334"));
            if (!checkpoint && members.length !== expected)
                throw new Error(tr("m335", { p0: members.length, p1: expected }));
            if (!retryMembers) {
                this.cachedMembers = members;
                this.membersLoaded = true;
            }
            this.totalMembers = retryMembers ? this.totalMembers : members.length;
            if (this.requiresSftpForLargeCount(members.length) && (!uploadDuringGeneration || !this.hasSftpConfig))
                throw new Error(this.largeSetSftpMessage(members.length));
            if (checkpoint?.recordCacheId) {
                recordCache = await MarcRecordCache.open(checkpoint.recordCacheId).catch(() => null);
                if (!recordCache) this.log(tr('m591'));
            }
            if (!checkpoint && (this.hasWildcardFields || this.hasPreparedRecords)) {
                const discoveryStart = Date.now();
                const prepared = !retryMembers && this.hasPreparedRecords
                    ? this.preparedRecords : await this.fetchPreparedRecords(members);
                recordCache = prepared.cache;
                if (!retryMembers && this.preparedRecords !== prepared) {
                    await this.releasePreparedRecords();
                    this.preparedRecords = prepared;
                    this.detectionKey = '';
                }
                const specs = await this.analysePreparedRecords(prepared, !retryMembers);
                this.marcPhaseMs += Date.now() - discoveryStart;
                discoveryFailedIndexes = prepared.failedIndexes;
                this.generationErrors = [...prepared.errors];
                this.setOutputSpecs(specs);
                if (retryMembers) this.detectionKey = '';
                counts.statCounts = [...(this.includeNetworkZoneId ? ['NZ_MMS_ID'] : []), ...this.valueHeaders].map(() => 0);
                this.lastRunTemplate = this.captureTemplate();
            }
            const discoveryFailures = new Set(discoveryFailedIndexes);
            const schemaLabels = new Set(this.outputSpecs.map(spec => this.marc.specLabel(spec)));
            if (uploadDuringGeneration && !checkpoint?.pending)
                await save();
            if (checkpoint?.pending) {
                const pending = checkpoint.pending;
                this.generationErrors = [...pending.errors];
                Object.assign(counts, pending.counters, { statCounts: [...pending.counters.statCounts], holdingKeys: [...(pending.counters.holdingKeys || [])] });
                seenHoldings.clear(); counts.holdingKeys.forEach(key => seenHoldings.add(key));
                groups.clear();
                pending.groups.forEach(group => groups.set(group.value, { ...group, ids: [...group.ids] }));
                this.activePart = pending.nextPart;
                for (const stored of pending.files) {
                    if (this.cancelled)
                        throw new Error(tr("m336"));
                    const file = { ...stored, uploaded: false, localCleared: false };
                    this.generatedFiles.push(file);
                    await deliver(file);
                }
                completed = pending.nextIndex;
                analysisOffset = pending.analysisOffset;
                await save();
            }
            this.log(tr("m337", { p0: this.selectedSet.name, p1: members.length, p2: this.reportMode }));
            this.log(tr("m338"));
            const marcStart = Date.now();
            for (let offset = completed; offset < members.length; offset += batchSize) {
                if (this.cancelled)
                    break;
                this.phaseText = tr("m339");
                const batch = members.slice(offset, offset + batchSize);
                const results = await orderedMap(batch, WORKER_COUNT, async (member, index) => {
                    if (this.cancelled || discoveryFailures.has(offset + index))
                        return { member, records: [] as MarcRecord[], error: '' };
                    const cached = recordCache ? await recordCache.get(offset + index) : null;
                    if (recordCache && cached === null && !checkpoint) throw new Error(tr('m590'));
                    try {
                        return { member, records: cached ?? await this.almaApi.fetchMemberRecords(member, this.selectedSet.contentType, this.holdingsMode), error: '' };
                    }
                    catch (err: any) {
                        return { member, records: [] as MarcRecord[], error: err.message || String(err) };
                    }
                });
                if (this.cancelled)
                    break;
                const rows: ReportRow[] = [];
                for (const result of results) {
                    if (result.error) {
                        this.generationErrors.push({ memberId: this.memberDisplayId(result.member), member: result.member,
                            recordType: this.getContentTypeLabel(this.selectedSet.contentType), message: result.error });
                    }
                    for (const record of result.records) {
                        if (this.parsedSpecs.some(spec => spec.tag.includes('?'))) {
                            const tags = [...record.controlfields.map(field => field.tag), ...record.datafields.map(field => field.tag)];
                            if (this.marc.resolveFieldSpecs(this.parsedSpecs, tags).some(spec => this.isDetectedColumnSelected(this.marc.specLabel(spec)) && !schemaLabels.has(this.marc.specLabel(spec))))
                                throw new Error(tr('m566'));
                        }
                        if (record.holding_id) {
                            const key = record.mms_id + '/' + record.holding_id;
                            if (seenHoldings.has(key)) continue;
                            seenHoldings.add(key); counts.holdingKeys.push(key);
                        }
                        counts.processed++;
                        const processed = this.processRecord(record);
                        if (processed.reason === 'filter') {
                            counts.filtered++;
                            continue;
                        }
                        if (processed.reason === 'empty') {
                            counts.skipped++;
                            continue;
                        }
                        const row = processed.row;
                        counts.statsTotal++;
                        if (this.includeStats) {
                            [...(this.includeNetworkZoneId ? [row.network_zone_mms_id || ''] : []), ...row.values]
                                .forEach((value, index) => { if (value.trim())
                                counts.statCounts[index]++; });
                        }
                        if (this.reportMode === 'rows')
                            rows.push(row);
                        else
                            accumulateValue(groups, row.values[this.analysisColumn] || '', row.holding_id ? row.mms_id + '/' + row.holding_id : row.mms_id);
                    }
                }
                const files = chunkArray(rows, batchSize).map(chunk => this.writeOutputFile(chunk, this.outputSpecs, [...this.validCalculatedColumns.map(col => col.label), ...(this.comparisonEnabled ? ['VALOR_A', 'VALOR_B', 'COMPARACIO'] : [])], this.outputFormat, name));
                files.forEach(file => { counts.written += file.rows; counts.files++; });
                if (uploadDuringGeneration && files.length) {
                    await this.saveCheckpoint({ ...this.resumeCheckpoint, pending: {
                            files, nextIndex: offset + batch.length, nextPart: this.activePart, analysisOffset,
                            counters: { ...counts, statCounts: [...counts.statCounts] }, errors: this.generationErrors, groups: Array.from(groups.values()),
                        }, updatedAt: new Date().toISOString() });
                }
                for (const file of files) {
                    if (this.cancelled)
                        break;
                    await deliver(file);
                }
                if (this.cancelled)
                    break;
                completed = offset + batch.length;
                // Only the full source batch and every output file have been acknowledged here.
                if (uploadDuringGeneration)
                    await save();
                this.progress = 20 + Math.round(completed / Math.max(1, members.length) * 77);
                this.progressText = tr("m333", { p0: completed, p1: members.length });
                this.phaseDetailText = tr("m340", { p0: counts.processed, p1: this.generationErrors.length });
            }
            this.marcPhaseMs += Date.now() - marcStart;
            if (!this.cancelled && this.reportMode !== 'rows') {
                this.phaseText = tr("m341");
                const table = analysisTable(groups, this.reportMode);
                for (const chunk of chunkArray(table.rows.slice(analysisOffset), batchSize)) {
                    if (this.cancelled)
                        break;
                    const content = this.marc.buildTable(table.headers, chunk, this.outputFormat);
                    const file = this.createGeneratedFile(content, chunk.length, name, this.outputFormat);
                    counts.written += file.rows;
                    counts.files++;
                    if (uploadDuringGeneration) {
                        await this.saveCheckpoint({ ...this.resumeCheckpoint, pending: {
                                files: [file], nextIndex: completed, nextPart: this.activePart, analysisOffset: analysisOffset + chunk.length,
                                counters: { ...counts, statCounts: [...counts.statCounts] }, errors: this.generationErrors, groups: Array.from(groups.values()),
                            }, updatedAt: new Date().toISOString() });
                    }
                    await deliver(file);
                    analysisOffset += chunk.length;
                    if (uploadDuringGeneration)
                        await save();
                }
            }
            complete = !this.cancelled && completed === members.length;
            if (complete) {
                this.progress = 100;
                this.progressText = '100%';
                if (uploadDuringGeneration && this.resumeCheckpoint?.runId === this.activeRunId)
                    await this.clearCheckpoint();
            }
        }
        catch (err: any) {
            this.log('ERROR: ' + (err.message || err));
            if (!this.cancelled)
                this.alert.error(err.message || String(err));
        }
        finally {
            const elapsed = formatDuration(Date.now() - this.startTime);
            const status = !complete ? 'incomplete' : this.generationErrors.length ? 'with_errors' : 'complete';
            this.generationSummary = {
                status, expectedMembers: expected, recoveredMembers: members.length,
                setName: this.selectedSet.name, setId: this.selectedSet.id, contentType: this.getContentTypeLabel(this.selectedSet.contentType),
                totalMembers: expected, processedRecords: counts.processed, writtenRows: counts.written,
                skippedEmptyRows: counts.skipped, filteredOutRows: counts.filtered,
                errorCount: this.generationErrors.length, fileCount: counts.files, elapsed,
                stats: this.includeStats ? this.buildMarcStats([...(this.includeNetworkZoneId ? ['NZ_MMS_ID'] : []), ...this.valueHeaders], counts.statCounts, counts.statsTotal) : [],
                timings: { members: formatDuration(this.memberPhaseMs), marc: formatDuration(this.marcPhaseMs),
                    files: formatDuration(this.filePhaseMs), sftp: formatDuration(this.sftpPhaseMs), total: elapsed },
                sftp: uploadDuringGeneration ? { uploaded: this.streamUploadedCount, failed: this.failedUploadFiles.length, localPending: this.downloadableFiles.length } : undefined,
            };
            this.log(tr("m342", { p0: status === 'complete' ? tr("m174") : status === 'with_errors' ? tr("m175") : tr("m176"), p1: counts.written, p2: elapsed }));
            this.finishGeneration(status === 'complete');
            if (status === 'with_errors')
                this.alert.error(tr("m343", { p0: this.generationErrors.length }));
            if (recordCache && recordCache.id !== this.preparedRecords?.cache.id) {
                if (this.resumeCheckpoint?.recordCacheId === recordCache.id) recordCache.close();
                else await recordCache.remove().catch(() => undefined);
            }
        }
    }
    private createGeneratedFile(content: string, rows: number, name: string, format: OutputFormat): GeneratedFile {
        const batch = this.activePart++;
        const file: GeneratedFile = { name: `${name}_${this.activeRunId}_part${String(batch).padStart(4, '0')}.${format}`,
            content, batch, rows, bytes: new TextEncoder().encode(content).length };
        this.generatedFiles.push(file);
        this.log(tr("m344", { p0: batch, p1: rows, p2: file.name }));
        return file;
    }
    private writeOutputFile(rows: ReportRow[], specs: FieldSpec[], calculatedHeaders: string[], format: OutputFormat, name: string): GeneratedFile {
        const started = Date.now();
        const content = this.marc.buildOutput(rows, specs, format, this.includeLeader, this.includeNetworkZoneId, calculatedHeaders, this.selectedSet?.contentType === 'IEP');
        const file = this.createGeneratedFile(content, rows.length, name, format);
        this.filePhaseMs += Date.now() - started;
        return file;
    }
    downloadFile(file: GeneratedFile): void {
        if (file.content)
            this.zip.downloadFiles([file], this.selectedSet?.id || 'informe');
    }
    async retryFile(file: GeneratedFile): Promise<void> {
        if (this.busy || !file.content || !this.hasSftpConfig)
            return;
        this.sftpUploading = true;
        try {
            await this.uploadGeneratedFileDuringGeneration(file, this.loadConfig());
        }
        finally {
            this.sftpUploading = false;
            this.refreshSftpSummary();
        }
    }
    private refreshSftpSummary(): void {
        if (this.generationSummary)
            this.generationSummary.sftp = {
                uploaded: this.generatedFiles.filter(file => file.uploaded).length,
                failed: this.failedUploadFiles.length, localPending: this.downloadableFiles.length,
            };
    }
    private async uploadGeneratedFileDuringGeneration(file: GeneratedFile, cfg: AppConfig): Promise<void> {
        const started = Date.now();
        try {
            const result = await this.sftp.uploadSingle(file, cfg);
            if (result.success) {
                this.streamUploadedCount++;
                file.uploaded = true;
                file.uploadError = '';
                file.content = '';
                file.localCleared = true;
                this.log(tr("m345", { p0: file.name }));
            }
            else {
                this.streamUploadErrorCount++;
                file.uploaded = false;
                file.uploadError = result.error || tr("m346");
                this.log(tr("m347", { p0: file.name, p1: file.uploadError }));
            }
        }
        catch (err: any) {
            this.streamUploadErrorCount++;
            file.uploaded = false;
            file.uploadError = err.message || String(err);
            this.log(tr("m347", { p0: file.name, p1: file.uploadError }));
        }
        finally {
            this.sftpPhaseMs += Date.now() - started;
        }
    }
    private finishGeneration(success: boolean): void {
        this.generating = false;
        this.sftpUploading = false;
        this.stopTimer();
        this.statusText = '';
        if (this.cancelled) {
            this.log(tr('m506'));
            this.alert.info(tr("m348"));
            return;
        }
        if (success && this.streamUploadMode && this.generatedFiles.length > 0) {
            if (this.streamUploadErrorCount > 0) {
                this.alert.error(tr("m349", { p0: this.streamUploadErrorCount }));
            }
            else {
                this.alert.success(tr("m350", { p0: this.elapsedFormatted, p1: this.streamUploadedCount }));
            }
        }
        else if (success && this.generatedFiles.length > 0) {
            this.alert.success(tr("m351", { p0: this.elapsedFormatted, p1: this.generatedFiles.length }));
        }
        else if (success) {
            this.alert.info(tr("m352"));
        }
    }
    get totalRowsWritten(): number {
        return this.generatedFiles.reduce((s, f) => s + f.rows, 0);
    }
    get downloadableFiles(): GeneratedFile[] {
        return this.generatedFiles.filter(file => !!file.content);
    }
    get hasDownloadableFiles(): boolean {
        return this.downloadableFiles.length > 0;
    }
    get failedUploadFiles(): GeneratedFile[] {
        return this.generatedFiles.filter(file => !!file.content && file.uploaded === false);
    }
    get localPendingFileCount(): number {
        return this.downloadableFiles.length;
    }
    cancelGeneration(): void { this.cancelled = true; }
    downloadFiles(): void {
        if (this.selectedSet && this.hasDownloadableFiles) {
            this.zip.downloadFiles(this.downloadableFiles, this.selectedSet.id);
        }
        else {
            this.alert.info(tr("m353"));
        }
    }
    downloadErrorReport(): void {
        if (!this.selectedSet || !this.generationErrors.length)
            return;
        const ts = this.formatFileTimestamp();
        const content = [
            ['MMS_ID', 'TIPUS', 'MOTIU'].join(','),
            ...this.generationErrors.map(error => [
                this.csvCell(error.memberId),
                this.csvCell(error.recordType),
                this.csvCell(error.message),
            ].join(',')),
        ].join('\n');
        this.zip.downloadFiles([{
                name: `errors_${this.selectedSet.id}_${ts}.csv`,
                content,
                batch: 1,
                rows: this.generationErrors.length,
            }], this.selectedSet.id);
    }
    private csvCell(value: string): string {
        const text = String(value ?? '');
        return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }
    private memberDisplayId(member: AlmaSetMember): string {
        return member.id || member.mms_id || member.holding_id || member.bib_id || tr("m354");
    }
    async uploadToSftp(): Promise<void> {
        const files = this.downloadableFiles;
        if (!files.length) {
            this.alert.error(tr("m355"));
            return;
        }
        const cfg = this.loadConfig();
        if (!cfg.sftpHost || !cfg.sftpUsername || !cfg.sftpBackendUrl) {
            this.alert.error(this.isAdmin ? tr("m356") : tr("m635"));
            return;
        }
        this.sftpUploading = true;
        this.progress = 0;
        const started = Date.now();
        this.statusText = tr("m357");
        this.startTimer();
        this.log('');
        this.log('══════════════════════════════════════════');
        this.log(tr("m358"));
        this.log('══════════════════════════════════════════');
        const { successCount, totalCount } = await this.sftp.uploadAllFiles(files, cfg, (name, ok, idx, total) => {
            this.log(`  ${ok ? '✓' : '✗'} ${name}`);
            const file = files.find(f => f.name === name);
            if (file) {
                file.uploaded = ok;
                file.uploadError = ok ? '' : tr("m359");
                if (ok) {
                    file.content = '';
                    file.localCleared = true;
                }
            }
            this.progress = Math.round(((idx + 1) / total) * 100);
            this.statusText = tr("m360", { p0: idx + 1, p1: total });
        });
        this.sftpPhaseMs += Date.now() - started;
        this.log(tr("m361", { p0: successCount, p1: totalCount, p2: this.elapsedFormatted }));
        this.progress = 100;
        this.statusText = '';
        this.sftpUploading = false;
        this.stopTimer();
        this.refreshSftpSummary();
        if (successCount === totalCount) {
            this.alert.success(tr("m362", { p0: successCount, p1: this.elapsedFormatted }));
            try {
                const ld = await this.sftp.listRemoteFiles(cfg);
                if (ld.success) {
                    this.sftpFiles = ld.files;
                    this.sftpDirectory = ld.directory;
                    this.showSftpSection = true;
                }
            }
            catch { }
        }
        else {
            this.alert.error(tr("m363", { p0: successCount, p1: totalCount, p2: totalCount - successCount }));
        }
    }
    async retryFailedSftpUploads(): Promise<void> {
        const failed = this.failedUploadFiles;
        if (!failed.length) {
            this.alert.info(tr("m364"));
            return;
        }
        const cfg = this.loadConfig();
        if (!cfg.sftpHost || !cfg.sftpUsername || !cfg.sftpBackendUrl) {
            this.alert.error(this.isAdmin ? tr("m356") : tr("m635"));
            return;
        }
        this.retryingSftp = true;
        this.sftpUploading = true;
        this.progress = 0;
        this.statusText = tr("m365");
        let okCount = 0;
        for (let i = 0; i < failed.length; i++) {
            const file = failed[i];
            await this.uploadGeneratedFileDuringGeneration(file, cfg);
            if (file.uploaded)
                okCount++;
            this.progress = Math.round(((i + 1) / failed.length) * 100);
            this.statusText = tr("m366", { p0: i + 1, p1: failed.length });
        }
        this.retryingSftp = false;
        this.sftpUploading = false;
        this.refreshSftpSummary();
        this.statusText = '';
        this.progress = 100;
        if (okCount === failed.length)
            this.alert.success(tr("m367"));
        else
            this.alert.error(tr("m368", { p0: failed.length - okCount }));
    }
}
