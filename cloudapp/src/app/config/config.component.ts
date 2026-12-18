import { legacyFilterTree, normalizeFilterTree } from '../services/filter-tree';
import { tr, I18nService } from '../i18n/i18n.service';
import { templateType, expandLegacyTemplates, TEMPLATE_TYPES, TemplateType } from '../services/template-types';
import { Component, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { AlertService } from '@exlibris/exl-cloudapp-angular-lib';
import { MarcService } from '../services/marc.service';
import { SftpService, SftpBackendError } from '../services/sftp.service';
import { AppConfigService } from '../services/app-config.service';
import { rowsPerFileError } from '../services/report-limits';
import type { CalculatedColumn, MarcFilter, MarcFilterOperator, ReportTemplate, ReportDefaults, MarcFilterGroup, AppConfig } from '../models/types';
interface SftpFormData {
    sftpHost: string;
    sftpPort: number;
    sftpUsername: string;
    sftpPassword: string;
    sftpPrivateKey: string;
    sftpPath: string;
    sftpBackendUrl: string;
}
type ConfigTab = 'sftp' | 'templates';
interface TemplateFieldRow {
    tag: string;
    subfields: string;
}
interface TemplateEditorDraft {
    templateExcludedFields: string[];
    templateForm: { title: string; description: string };
    templateRows: TemplateFieldRow[];
    templateCalculatedColumns: CalculatedColumn[];
    templateFilters: MarcFilter[];
    templateFilterTree: MarcFilterGroup | null;
    templateOptions: ReportDefaults;
    editingTemplateId: string;
}
@Component({
    selector: 'app-config',
    templateUrl: './config.component.html',
    styleUrls: ['./config.component.scss']
})
export class ConfigComponent implements OnInit {
    templateExcludedFields: string[] = [];
    readonly t = tr;
    activeTab: ConfigTab = 'templates';
    configLoading = true;
    templateSaving = false;
    templateScope: 'personal' | 'institution' = 'personal';
    private personalTemplates: ReportTemplate[] = [];
    private institutionalTemplates: ReportTemplate[] = [];
    private loadedConfig: AppConfig = {};
    get isAdmin(): boolean { return this.appConfig.isAdmin === true; }
    get canManageTemplates(): boolean { return this.templateScope === 'personal' || this.isAdmin; }
    templateTitle(template: ReportTemplate): string { return template.titleKey ? tr(template.titleKey) : template.title; }
    form: SftpFormData = {
        sftpHost: '', sftpPort: 22, sftpUsername: '', sftpPassword: '',
        sftpPrivateKey: '', sftpPath: '/',
        sftpBackendUrl: '/api/upload',
    };
    testResult = '';
    testOk = false;
    testVisible = false;
    testing = false;
    saving = false;
    saveOk = false;
    listing = false;
    remoteFiles: any[] = [];
    remoteDirectory = '';
    showRemoteFiles = false;
    showPrivateKey = false;
    templates: ReportTemplate[] = [];
    templateOptions: ReportDefaults = { filterGroupsJoin: 'AND', outputFormat: 'csv', subfieldSep: ' ', multiSep: ';', skipEmptyRows: true, holdingsMode: 'members', reportMode: 'rows', analysisColumn: 0, maxRowsPerFile: 1000, comparisonLeft: '008[7-10]', comparisonRight: '264c' };
    templateContentType: TemplateType = 'BIB';
    private templateDrafts: Partial<Record<TemplateType, TemplateEditorDraft>> = {};
    private scopeDrafts: Partial<Record<'personal' | 'institution', Partial<Record<TemplateType, TemplateEditorDraft>>>> = {};
    templateForm = { title: '', description: '' };
    templateRows: TemplateFieldRow[] = [
        { tag: '245', subfields: 'a$b' },
        { tag: '100', subfields: 'a' },
    ];
    templateCalculatedColumns: CalculatedColumn[] = [];
    templateFilters: MarcFilter[] = [];
    templateFilterTree: MarcFilterGroup | null = null;
    readonly filterValidation = (filter: MarcFilter): string => this.templateFilterRowMessage(this.templateFilters.indexOf(filter));
    editingTemplateId = '';
    templateSaveOk = false;
    showTemplateCalculatedHelp = false;
    showTemplateFilterHelp = false;
    showTemplateAnalysisHelp = false;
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
    // Point 2: Inject Router to return to the main page
    constructor(private alert: AlertService, private router: Router, public marc: MarcService, private appConfig: AppConfigService, private sftp: SftpService, public i18n: I18nService = new I18nService()) { this.cancelTemplateEdit(); }
    ngOnInit(): void { void this.loadForm().catch(error => this.alert.error(error.message || tr('m633'))); }
    // Point 2: Navigate back
    goBack(): void { this.router.navigate(['/']); }
    private async loadForm(): Promise<void> {
      try {
        const cfg = await this.appConfig.load();
        this.loadedConfig = cfg;
        if (this.isAdmin) Object.assign(this.form, cfg);
        this.personalTemplates = (cfg.reportTemplates || []).map(t => this.normalizeTemplate(t));
        this.institutionalTemplates = (cfg.institutionalTemplates || []).map(t => ({ ...this.normalizeTemplate(t), titleKey: t.titleKey }));
        this.selectTemplateScope('institution');
      } finally { this.configLoading = false; }
    }
    selectTemplateScope(scope: 'personal' | 'institution'): void {
        if (this.templateSaving || scope === this.templateScope) return;
        this.templateDrafts[this.templateContentType] = this.captureDraft();
        this.scopeDrafts[this.templateScope] = this.templateDrafts;
        this.templateScope = scope;
        this.templates = JSON.parse(JSON.stringify(scope === 'institution' ? this.institutionalTemplates : this.personalTemplates));
        this.templateDrafts = this.scopeDrafts[scope] || {};
        const draft = this.templateDrafts[this.templateContentType];
        if (draft) Object.assign(this, JSON.parse(JSON.stringify(draft)));
        else this.cancelTemplateEdit();
    }
    async copyToPersonal(template: ReportTemplate): Promise<void> {
        if (this.templateSaving) return;
        const copy = this.normalizeTemplate(JSON.parse(JSON.stringify(template)));
        copy.id = this.createTemplateId();
        copy.title = this.templateTitle(template) + ' ' + tr('m372');
        this.selectTemplateScope('personal');
        this.templates.push(copy);
        try { await this.persistConfig(); this.editTemplate(copy); }
        catch { this.alert.error(tr('m374')); }
    }
    private async persistConfig(): Promise<void> {
        if (this.templateSaving || !this.canManageTemplates) throw new Error(tr('m627'));
        this.templateSaving = true;
        try {
            if (this.templateScope === 'institution') {
                await this.appConfig.saveInstitutionTemplates(this.templates);
                this.institutionalTemplates = JSON.parse(JSON.stringify(this.templates));
            } else {
                await this.appConfig.save({ ...this.loadedConfig, reportTemplates: this.templates });
                this.personalTemplates = JSON.parse(JSON.stringify(this.templates));
            }
        } catch (error) {
            this.templates = JSON.parse(JSON.stringify(this.templateScope === 'institution' ? this.institutionalTemplates : this.personalTemplates));
            throw error;
        } finally { this.templateSaving = false; }
    }
    async saveConfig(): Promise<void> {
        if (!this.isAdmin) { this.showResult(tr('m627'), false); return; }
        if (!this.form.sftpHost.trim() || !this.form.sftpUsername.trim() || !this.form.sftpBackendUrl.trim()) {
            this.showResult(tr("m369"), false);
            return;
        }
        this.saving = true;
        try {
            await this.appConfig.saveSftp(this.form);
            this.saveOk = true;
            this.alert.success(tr("m370"));
            setTimeout(() => this.saveOk = false, 3000);
        }
        catch {
            this.alert.error(tr("m371"));
        }
        this.saving = false;
    }
    async duplicateTemplate(template: ReportTemplate): Promise<void> {
        if (this.templateSaving) return;
        if (!this.canManageTemplates) { this.alert.error(tr('m627')); return; }
        const copy = this.normalizeTemplate(JSON.parse(JSON.stringify(template)));
        copy.id = this.createTemplateId();
        copy.title = this.templateTitle(template) + ' ' + tr("m372");
        this.templates.push(copy);
        try {
            await this.persistConfig();
            this.editTemplate(copy);
            this.alert.success(tr("m373"));
        }
        catch {
            this.alert.error(tr("m374"));
        }
    }
    async saveTemplate(): Promise<void> {
        if (this.templateSaving) return;
        if (!this.canManageTemplates) { this.alert.error(tr('m627')); return; }
        if (this.templateBatchSizeError) { this.alert.error(this.templateBatchSizeError); return; }
        if (!TEMPLATE_TYPES.includes(this.templateContentType)) {
            this.alert.error(tr("m375"));
            return;
        }
        const title = this.templateForm.title.trim();
        const description = this.templateForm.description.trim();
        const fields = this.serializeTemplateRows();
        const calculatedColumns = this.serializeTemplateCalculatedColumns();
        const filters = this.serializeTemplateFilters();
        if (!title) {
            this.alert.error(tr("m376"));
            return;
        }
        if (this.templateRows.some((_, i) => !!this.templateRowMessage(i))) {
            this.alert.error(tr("m377"));
            return;
        }
        const calcErrorIndex = this.templateCalculatedColumns.findIndex((_, i) => !!this.templateCalculatedColumnMessage(i));
        if (calcErrorIndex >= 0) {
            this.alert.error(tr("m283", { p0: calcErrorIndex + 1, p1: this.templateCalculatedColumnMessage(calcErrorIndex) }));
            return;
        }
        const filterErrorIndex = this.templateFilters.findIndex((filter, i) => filter.enabled && !!this.templateFilterRowMessage(i));
        if (filterErrorIndex >= 0) {
            this.alert.error(tr("m284", { p0: filterErrorIndex + 1, p1: this.templateFilterRowMessage(filterErrorIndex) }));
            return;
        }
        const savedOptions = this.templateOptions;
        if (!this.marc.parseFieldSpecs(fields).length && !calculatedColumns.length && !savedOptions?.includeLeader && !savedOptions?.includeNetworkZoneId && !savedOptions?.comparisonEnabled) {
            this.alert.error(tr("m378"));
            return;
        }
        const template: ReportTemplate = {
            contentType: this.templateContentType,
            options: { ...this.templateOptions },
            id: this.editingTemplateId || this.createTemplateId(),
            title,
            description,
            fields,
            excludedFields: [...this.templateExcludedFields],
            calculatedColumns,
            filters,
            filterTree: normalizeFilterTree(this.templateFilterTree, filters) || legacyFilterTree(filters, this.templateOptions.filterGroupsJoin),
        };
        const existingIndex = this.templates.findIndex(t => t.id === template.id);
        if (existingIndex >= 0)
            this.templates[existingIndex] = template;
        else
            this.templates.push(template);
        try {
            await this.persistConfig();
            this.templateSaveOk = true;
            this.alert.success(tr("m379"));
            this.cancelTemplateEdit();
            setTimeout(() => this.templateSaveOk = false, 3000);
        }
        catch {
            this.alert.error(tr("m380"));
        }
    }
    get templateBatchSizeError(): string { return rowsPerFileError(this.templateOptions.maxRowsPerFile); }
    editTemplate(template: ReportTemplate): void {
        if (this.templateSaving || !this.canManageTemplates) return;
        this.templateExcludedFields = [...(template.excludedFields || [])];
        this.templateOptions = { filterGroupsJoin: 'AND', outputFormat: 'csv', subfieldSep: ' ', multiSep: ';', skipEmptyRows: true, holdingsMode: 'members', reportMode: 'rows', analysisColumn: 0, maxRowsPerFile: 1000, ...template.options };
        this.templateContentType = templateType(template);
        this.editingTemplateId = template.id;
        this.templateForm = { title: this.templateTitle(template), description: template.description || '' };
        this.templateRows = this.parseTemplateRows(template.fields);
        this.templateCalculatedColumns = (template.calculatedColumns ?? []).map(col => ({
            id: col.id || this.createTemplateId(),
            label: col.label || '',
            expression: col.expression || '',
        }));
        if (this.templateOptions.analysisField) {
            this.templateOptions.analysisColumn = this.templateAnalysisHeaders.indexOf(this.templateOptions.analysisField);
        }
        this.templateFilters = (template.filters ?? []).map(filter => ({
            id: filter.id || this.createTemplateId(),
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
        this.templateFilterTree = normalizeFilterTree(template.filterTree, this.templateFilters) || legacyFilterTree(this.templateFilters, this.templateOptions.filterGroupsJoin);
    }
    async deleteTemplate(template: ReportTemplate): Promise<void> {
        if (this.templateSaving) return;
        if (!this.canManageTemplates) { this.alert.error(tr('m627')); return; }
        this.templates = this.templates.filter(t => t.id !== template.id);
        if (this.editingTemplateId === template.id)
            this.cancelTemplateEdit();
        try {
            await this.persistConfig();
            this.alert.success(tr("m381"));
        }
        catch {
            this.alert.error(tr("m382"));
        }
    }
    exportTemplates(): void {
        if (!this.visibleTemplates.length) {
            this.alert.info(tr("m383"));
            return;
        }
        const payload = {
            version: 2,
            exportedAt: new Date().toISOString(),
            reportTemplates: this.visibleTemplates,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `plantilles_informes_${new Date().toISOString().slice(0, 10)}.json`;
        link.click();
        URL.revokeObjectURL(url);
    }
    exportTemplate(template: ReportTemplate): void {
        const payload = {
            version: 2,
            exportedAt: new Date().toISOString(),
            reportTemplate: template,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `plantilla_${this.fileSafeName(template.title)}_${new Date().toISOString().slice(0, 10)}.json`;
        link.click();
        URL.revokeObjectURL(url);
    }
    importTemplates(event: Event): void {
        if (this.templateSaving) return;
        if (!this.canManageTemplates) { this.alert.error(tr('m627')); return; }
        const input = event.target as HTMLInputElement;
        const file = input.files && input.files[0];
        if (!file)
            return;
        const reader = new FileReader();
        const importScope = this.templateScope;
        reader.onload = async () => {
            try {
                if (this.templateSaving || !this.canManageTemplates || this.templateScope !== importScope) throw new Error(tr('m627'));
                const parsed = JSON.parse(String(reader.result || ''));
                const rawTemplates = expandLegacyTemplates(this.extractTemplatesFromJson(parsed));
                const imported = rawTemplates
                    .filter((t: any) => t && t.title && (t.fields || t.calculatedColumns?.length || t.options?.includeLeader || t.options?.includeNetworkZoneId || t.options?.comparisonEnabled))
                    .map((t: any) => this.normalizeTemplate(t));
                if (!imported.length) {
                    this.alert.error(tr("m384"));
                    input.value = '';
                    return;
                }
                imported.forEach(template => {
                    const existingIndex = this.templates.findIndex(t => t.id === template.id);
                    if (existingIndex >= 0)
                        this.templates[existingIndex] = template;
                    else
                        this.templates.push(template);
                });
                await this.persistConfig();
                this.alert.success(tr("m385", { p0: imported.length }));
            }
            catch (err: any) {
                this.alert.error(tr("m386") + (err.message || err));
            }
            finally {
                input.value = '';
            }
        };
        reader.readAsText(file);
    }
    cancelTemplateEdit(): void {
        this.templateExcludedFields = [];
        delete this.templateDrafts[this.templateContentType];
        this.templateOptions = { filterGroupsJoin: 'AND', outputFormat: 'csv', subfieldSep: ' ', multiSep: ';', skipEmptyRows: true, holdingsMode: 'members', reportMode: 'rows', analysisColumn: 0, maxRowsPerFile: 1000, comparisonLeft: '008[7-10]', comparisonRight: '264c' };
        this.editingTemplateId = '';
        this.templateForm = { title: '', description: '' };
        const key = this.visiblePresetKeys[0];
        this.templateRows = this.parseTemplateRows(this.marc.PRESETS[key].value);
        this.templateCalculatedColumns = [];
        this.templateFilters = [];
        this.templateFilterTree = null;
    }
    get templateGroupNames(): string[] { return Array.from(new Set(this.templateFilters.map(filter => filter.group?.trim() || 'A'))); }
    addTemplateGroup(): void {
        let n = 1;
        while (this.templateGroupNames.includes('G' + n))
            n++;
        this.addTemplateFilter('G' + n);
    }
    renameTemplateGroup(oldName: string, name: string): void {
        const clean = name.trim();
        if (!clean || (clean !== oldName && this.templateGroupNames.includes(clean)))
            return;
        this.templateFilters.filter(filter => (filter.group?.trim() || 'A') === oldName).forEach(filter => filter.group = clean);
    }
    removeTemplateGroup(group: string): void { this.templateFilters = this.templateFilters.filter(filter => (filter.group?.trim() || 'A') !== group); }
    isFirstInTemplateGroup(index: number): boolean {
        return this.templateFilters.findIndex(filter => filter.enabled && (filter.group?.trim() || 'A') === (this.templateFilters[index].group?.trim() || 'A')) === index;
    }
    get visibleTemplates(): ReportTemplate[] {
        return this.templates.filter(template => templateType(template) === this.templateContentType);
    }
    get visiblePresetKeys(): string[] {
        return this.marc.presetKeys.filter(key => this.marc.PRESETS[key].contentType === this.templateContentType);
    }
    templateCount(type: TemplateType): number { return this.templates.filter(template => templateType(template) === type).length; }
    private captureDraft(): TemplateEditorDraft {
        return JSON.parse(JSON.stringify({
            templateExcludedFields: this.templateExcludedFields,
            templateForm: this.templateForm, templateRows: this.templateRows,
            templateCalculatedColumns: this.templateCalculatedColumns, templateFilters: this.templateFilters,
            templateFilterTree: this.templateFilterTree, templateOptions: this.templateOptions, editingTemplateId: this.editingTemplateId,
        }));
    }
    selectTemplateType(type: TemplateType): void {
        if (this.templateSaving || !TEMPLATE_TYPES.includes(type) || type === this.templateContentType) return;
        this.templateDrafts[this.templateContentType] = this.captureDraft();
        this.templateContentType = type;
        const draft = this.templateDrafts[type];
        if (draft) Object.assign(this, JSON.parse(JSON.stringify(draft)));
        else this.cancelTemplateEdit();
    }
    createFromPreset(key: string): void {
        const preset = this.marc.PRESETS[key];
        if (!preset || preset.contentType !== this.templateContentType) return;
        this.cancelTemplateEdit();
        this.templateForm.title = tr(preset.label);
        this.templateRows = this.parseTemplateRows(preset.value);
    }
    templateTypeLabels(template: ReportTemplate): string {
        const type = templateType(template);
        return tr(type === 'BIB' ? 'm015' : type === 'AUTH' ? 'm017' : 'm016');
    }
    get templateAnalysisHeaders(): string[] {
        const headers = [...this.marc.parseFieldSpecs(this.serializeTemplateRows()).map(spec => this.marc.specLabel(spec)),
            ...this.templateCalculatedColumns.filter(col => col.label && col.expression).map(col => col.label),
            ...(this.templateOptions.comparisonEnabled ? ['VALOR_A', 'VALOR_B', 'COMPARACIO'] : [])];
        if (this.templateOptions.analysisField && !headers.includes(this.templateOptions.analysisField))
            headers.push(this.templateOptions.analysisField);
        return headers;
    }
    templateFieldCount(template: ReportTemplate): number {
        return this.marc.parseFieldSpecs(template.fields).length;
    }
    templateSummary(template: ReportTemplate): string {
        const labels = this.marc.parseFieldSpecs(template.fields).map(spec => this.marc.specLabel(spec));
        const visibleLabels = labels.length <= 5 ? labels.join(', ') : labels.slice(0, 5).join(', ') + tr("m387", { p0: labels.length - 5 });
        const extras: string[] = [];
        if (template.calculatedColumns?.length)
            extras.push(tr("m388", { p0: template.calculatedColumns.length, p1: template.calculatedColumns.length !== 1 ? 'es' : '' }));
        if (template.filters?.length)
            extras.push(tr("m389", { p0: template.filters.length, p1: template.filters.length !== 1 ? 's' : '' }));
        return [visibleLabels, ...extras].filter(Boolean).join(' - ');
    }
    templateDescription(template: ReportTemplate): string {
        return (template.description || '').trim();
    }
    addTemplateRow(): void {
        this.templateRows.push({ tag: '', subfields: '' });
    }
    removeTemplateRow(i: number): void {
        if (this.templateRows.length > 1)
            this.templateRows.splice(i, 1);
    }
    moveTemplateRow(i: number, dir: -1 | 1): void {
        const j = i + dir;
        if (j < 0 || j >= this.templateRows.length)
            return;
        [this.templateRows[i], this.templateRows[j]] = [this.templateRows[j], this.templateRows[i]];
    }
    addTemplateCalculatedColumn(): void {
        this.templateCalculatedColumns.push({
            id: this.createTemplateId(),
            label: '',
            expression: '',
        });
    }
    removeTemplateCalculatedColumn(i: number): void {
        this.templateCalculatedColumns.splice(i, 1);
    }
    moveTemplateCalculatedColumn(i: number, dir: -1 | 1): void {
        const j = i + dir;
        if (j < 0 || j >= this.templateCalculatedColumns.length)
            return;
        [this.templateCalculatedColumns[i], this.templateCalculatedColumns[j]] =
            [this.templateCalculatedColumns[j], this.templateCalculatedColumns[i]];
    }
    templateCalculatedColumnMessage(i: number): string {
        const col = this.templateCalculatedColumns[i];
        if (!col)
            return '';
        if (!col.label.trim() && !col.expression.trim())
            return '';
        if (!col.label.trim())
            return tr("m301");
        if (!col.expression.trim())
            return tr("m302");
        if (this.templateCalculatedColumns.findIndex(other => other.label.trim().toLowerCase() === col.label.trim().toLowerCase()) !== i) {
            return tr("m303");
        }
        return '';
    }
    addTemplateFilter(group = this.templateGroupNames.slice(-1)[0] || 'A'): void {
        this.templateFilters.push({
            id: this.createTemplateId(),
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
    removeTemplateFilter(i: number): void {
        this.templateFilters.splice(i, 1);
    }
    templateFilterNeedsValue(operator: MarcFilterOperator): boolean {
        return operator === 'contains' || operator === 'not_contains' ||
            operator === 'equals' || operator === 'not_equals' ||
            operator === 'in' || operator === 'not_in';
    }
    templateFilterRowMessage(i: number): string {
        const filter = this.templateFilters[i];
        if (!filter)
            return '';
        const tag = filter.tag.trim();
        if (!filter.enabled && !tag && !filter.value.trim())
            return '';
        if (!/^\d{3}$/.test(tag))
            return tr("m308");
        if (!this.marc.isControlFieldTag(tag) && this.hasInvalidTemplateSubfields(filter.subfields)) {
            return tr("m309");
        }
        if (this.marc.isControlFieldTag(tag) && filter.subfields.trim()) {
            return tr("m310");
        }
        if (filter.indicators.trim() && !/^[0-9a-zA-Z _#\\]{1,2}$/.test(filter.indicators.trim())) {
            return tr("m311");
        }
        if (this.templateFilterNeedsValue(filter.operator) && !filter.value.trim()) {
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
    isControlTag(tag: string): boolean {
        return this.marc.isControlFieldTag((tag || '').trim());
    }
    isTemplateTagInvalid(tag: string): boolean {
        return !!tag && !this.marc.isValidFieldTag(tag.trim());
    }
    templateRowMessage(i: number): string {
        const row = this.templateRows[i];
        const tag = row.tag.trim();
        if (this.isTemplateTagInvalid(row.tag))
            return tr("m297");
        if (this.marc.isControlFieldTag(tag) && row.subfields.trim()) {
            return tr("m298");
        }
        if (!this.marc.isControlFieldTag(tag) && this.hasInvalidTemplateSubfields(row.subfields)) {
            return tr("m299");
        }
        if (this.isTemplateRowDuplicate(i))
            return tr("m390");
        return '';
    }
    private hasInvalidTemplateSubfields(subfields: string): boolean {
        const raw = subfields.trim();
        if (!raw)
            return false;
        const parts = raw.split('$')
            .map(p => p.trim().replace(/^\$/, '').toLowerCase())
            .filter(p => p.length > 0);
        return parts.length === 0 || parts.some(p => !/^[a-z0-9]$/.test(p));
    }
    private isTemplateRowDuplicate(i: number): boolean {
        const key = this.templateRowKey(this.templateRows[i]);
        return !!key && this.templateRows.findIndex(row => this.templateRowKey(row) === key) !== i;
    }
    private templateRowKey(row: TemplateFieldRow): string {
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
    private serializeTemplateRows(): string {
        return this.templateRows
            .map(row => {
            const tag = row.tag.trim();
            if (!this.marc.isValidFieldTag(tag))
                return '';
            if (this.marc.isControlFieldTag(tag))
                return tag;
            const subs = row.subfields.trim()
                .split('$').map(p => p.trim().replace(/^\$/, '').toLowerCase())
                .filter(p => /^[a-z0-9]$/.test(p));
            return tag + (subs.length ? '$' + subs.join('$') : '');
        })
            .filter((line, i, lines) => line && lines.indexOf(line) === i)
            .join('\n');
    }
    private serializeTemplateCalculatedColumns(): CalculatedColumn[] {
        return this.templateCalculatedColumns
            .map(col => ({
            id: col.id || this.createTemplateId(),
            label: col.label.trim(),
            expression: col.expression.trim(),
        }))
            .filter(col => col.label && col.expression);
    }
    private serializeTemplateFilters(): MarcFilter[] {
        return this.templateFilters
            .map(filter => ({
            id: filter.id || this.createTemplateId(),
            enabled: filter.enabled !== false,
            joinWith: (filter.joinWith === 'OR' ? 'OR' : 'AND') as 'AND' | 'OR',
            group: filter.group || 'A',
            tag: filter.tag.trim(),
            subfields: filter.subfields.trim(),
            indicators: filter.indicators.trim(),
            operator: filter.operator || 'exists',
            value: filter.value.trim(),
            start: filter.start ?? null,
            end: filter.end ?? null,
            repeatMin: filter.repeatMin ?? null,
            matchMode: filter.matchMode || 'any',
        }))
            .filter(filter => /^\d{3}$/.test(filter.tag));
    }
    private parseTemplateRows(fields: string): TemplateFieldRow[] {
        const rows = fields
            .split('\n')
            .map(line => line.trim())
            .filter(line => line.length > 0)
            .map(line => {
            const parts = line.split('$');
            return { tag: parts[0].trim(), subfields: parts.slice(1).join('$') };
        });
        return rows.length ? rows : [{ tag: '', subfields: '' }];
    }
    private createTemplateId(): string {
        return `custom_${Date.now()}_${Math.round(Math.random() * 100000)}`;
    }
    private extractTemplatesFromJson(parsed: any): any[] {
        if (Array.isArray(parsed))
            return parsed;
        if (Array.isArray(parsed?.reportTemplates))
            return parsed.reportTemplates;
        if (parsed?.reportTemplate)
            return [parsed.reportTemplate];
        if (parsed?.title && ('fields' in parsed || parsed.calculatedColumns?.length || parsed.options))
            return [parsed];
        return [];
    }
    private fileSafeName(value: string): string {
        return (value || 'plantilla')
            .trim()
            .replace(/[^a-zA-Z0-9_\-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 50) || 'plantilla';
    }
    private normalizeTemplate(raw: any): ReportTemplate {
        return {
            id: raw.id ? String(raw.id) : this.createTemplateId(),
            title: String(raw.title),
            description: String(raw.description || ''),
            contentType: templateType(raw),
            filterTree: raw.filterTree,
            fields: String(raw.fields || ''),
            excludedFields: Array.isArray(raw.excludedFields) ? raw.excludedFields.filter(value => typeof value === 'string') : [],
            options: raw.options,
            calculatedColumns: Array.isArray(raw.calculatedColumns)
                ? raw.calculatedColumns.map((col: any) => ({
                    id: col.id ? String(col.id) : this.createTemplateId(),
                    label: String(col.label || ''),
                    expression: String(col.expression || ''),
                }))
                : [],
            filters: Array.isArray(raw.filters)
                ? raw.filters.map((filter: any) => ({
                    id: filter.id ? String(filter.id) : this.createTemplateId(),
                    enabled: filter.enabled !== false,
                    joinWith: filter.joinWith === 'OR' ? 'OR' : 'AND',
                    group: String(filter.group || ''),
                    tag: String(filter.tag || ''),
                    subfields: String(filter.subfields || ''),
                    indicators: String(filter.indicators || ''),
                    operator: filter.operator || 'exists',
                    value: String(filter.value || ''),
                    start: filter.start ?? null,
                    end: filter.end ?? null,
                    repeatMin: filter.repeatMin ?? null,
                    matchMode: filter.matchMode || 'any',
                }))
                : [],
        };
    }
    get backendTestUrl(): string {
        return this.backendEndpoint('test');
    }
    get backendListUrl(): string {
        return this.backendEndpoint('list');
    }
    get backendHealthUrl(): string {
        return this.backendEndpoint('health');
    }
    private backendBaseUrl(): string {
        return (this.form.sftpBackendUrl || '')
            .trim()
            .replace(/\/upload(-batch)?\/?$/, '')
            .replace(/\/$/, '');
    }
    private backendEndpoint(route: string): string {
        const base = this.backendBaseUrl();
        if (!base)
            return '';
        if (/\.php$/i.test(base))
            return `${base}?route=${route}`;
        return `${base}/${route}`;
    }
    async testConnection(): Promise<void> {
        if (!this.isAdmin) { this.showResult(tr('m627'), false); return; }
        if (!this.form.sftpHost.trim() || !this.form.sftpUsername.trim() || !this.form.sftpBackendUrl.trim()) {
            this.showResult(tr("m369"), false);
            return;
        }
        this.testing = true;
        this.showResult(tr('m494'), false);
        try {
            const data = await this.sftp.testConnection(this.form);
            this.showResult(data.success
                ? tr("m391") + "\n" + (data.message || '')
                : tr('m563', { p0: this.form.sftpHost, p1: this.form.sftpPort,
                    p2: data.message || tr('m346') }), data.success);
        }
        catch (err: any) {
            this.showResult(err instanceof SftpBackendError
                ? tr('m563', { p0: this.form.sftpHost, p1: this.form.sftpPort, p2: err.message })
                : tr("m393", { p0: err.message, p1: this.form.sftpBackendUrl }), false);
        }
        finally {
            this.testing = false;
        }
    }
    async listRemoteFiles(): Promise<void> {
        if (!this.isAdmin) { this.showResult(tr('m627'), false); return; }
        this.listing = true;
        try {
            const data = await this.sftp.listRemoteFiles(this.form);
            if (data.success) {
                this.remoteFiles = data.files || [];
                this.remoteDirectory = data.directory || '';
                this.showRemoteFiles = true;
            }
            else {
                this.showResult('Error: ' + (data.error || ''), false);
            }
        }
        catch (err: any) {
            this.showResult('Error: ' + err.message, false);
        }
        this.listing = false;
    }
    hasTestPassed(): boolean { return this.testVisible && this.testOk; }
    private showResult(msg: string, ok: boolean): void { this.testResult = msg; this.testOk = ok; this.testVisible = true; }
}
