import { AccessService } from './access.service';
import { MarcService } from './marc.service';
import { tr } from '../i18n/i18n.service';
import { MAX_ROWS_PER_FILE } from './report-limits';
import { normalizeFilterTree } from './filter-tree';
import { templateType, expandLegacyTemplates } from './template-types';
import { Injectable } from '@angular/core';
import { CloudAppSettingsService, CloudAppConfigService } from '@exlibris/exl-cloudapp-angular-lib';
import { timeout } from 'rxjs/operators';

import type { AppConfig, ReportTemplate } from '../models/types';

@Injectable({ providedIn: 'root' })
export class AppConfigService {
  private readonly SETTINGS_TIMEOUT_MS = 5000;
  private personal: AppConfig = {};
  private institution: AppConfig = {};
  private institutionLoaded = false;
  private loaded = false;
  private loading: Promise<AppConfig> | null = null;
  constructor(private settings: CloudAppSettingsService, private central: CloudAppConfigService,
      private access: AccessService, private marc: MarcService) { }
  get isAdmin(): boolean { return this.access?.isAdmin === true; }
  private get STORAGE_KEY(): string { return 'marc_reports_user:' + (this.access?.identity || 'unidentified'); }
  get initialTemplates(): ReportTemplate[] {
    return this.marc.presetKeys.map(key => {
      const preset = this.marc.PRESETS[key];
      return { id: 'institution_' + key, title: tr(preset.label), titleKey: preset.label,
        contentType: preset.contentType as ReportTemplate['contentType'], fields: preset.value,
        options: this.normalizeReportDefaults({ maxRowsPerFile: 1000, holdingsMode: 'members' }) };
    });
  }
  get institutionalTemplates(): ReportTemplate[] {
    return this.institution.institutionalTemplates ?? this.initialTemplates;
  }
  async load(): Promise<AppConfig> {
    if (this.loaded) return this.compose();
    if (!this.loading) this.loading = this.readConfig();
    try { await this.loading; this.loaded = true; return this.compose(); }
    finally { this.loading = null; }
  }
  private async readConfig(): Promise<AppConfig> {
    await this.access.ready;
    if (!this.access.identity) return { reportTemplates: [], institutionalTemplates: this.initialTemplates };
    this.clearLegacyCredentials();
    const fallback = this.readStorage(localStorage) || this.readStorage(sessionStorage) || {};
    let cloud: AppConfig | null = null;
    if (this.canUseCloudSettings()) {
      // A failure is not an empty catalog: never overwrite shared data after a failed read.
      const raw = await this.settings.get().pipe(timeout(this.SETTINGS_TIMEOUT_MS)).toPromise();
      this.checkResponse(raw);
      cloud = raw && typeof raw === 'object' ? raw : null;
      this.personal = this.normalizeConfig(cloud || fallback);
      this.writeFallback(this.personal);
      const shared = await this.central.get().pipe(timeout(this.SETTINGS_TIMEOUT_MS)).toPromise();
      this.checkResponse(shared);
      this.institution = shared && typeof shared === 'object' ? shared : {};
      this.institutionLoaded = true;
    }
    this.personal = this.normalizeConfig(cloud || fallback);
    const legacy = { ...this.personal };
    if (!Array.isArray(this.institution.institutionalTemplates) && this.isAdmin && this.institutionLoaded) {
      this.institution = { ...this.sftpMetadata(legacy), ...this.institution, institutionalTemplates: this.initialTemplates };
      this.checkResponse(await this.central.set(this.institution).pipe(timeout(this.SETTINGS_TIMEOUT_MS)).toPromise());
    }
    this.writeFallback(this.personal);
    return this.compose();
  }
  loadFallback(): AppConfig {
    if (!this.access?.identity) return { reportTemplates: [], institutionalTemplates: this.initialTemplates };
    if (!Object.keys(this.personal).length) this.personal = this.normalizeConfig(this.readStorage(localStorage) || this.readStorage(sessionStorage) || {});
    return this.compose();
  }
  private compose(): AppConfig {
    const config: AppConfig = {
      reportTemplates: this.personal.reportTemplates || [], reportDefaults: this.personal.reportDefaults,
      institutionalTemplates: this.institutionalTemplates,
    };
    const credentials = this.hasSharedCredentials ? this.institution : this.isAdmin ? this.personal : {};
    Object.assign(config, this.sftpMetadata(this.institution), {
      sftpPassword: credentials.sftpPassword || '', sftpPrivateKey: credentials.sftpPrivateKey || '',
    });
    return config;
  }
  private get hasSharedCredentials(): boolean {
    return Object.prototype.hasOwnProperty.call(this.institution, 'sftpPassword') ||
      Object.prototype.hasOwnProperty.call(this.institution, 'sftpPrivateKey');
  }
  async save(config: AppConfig): Promise<void> {
    await this.load();
    if (!this.access.identity) throw new Error(tr('m627'));
    const personal = this.normalizeConfig({ reportTemplates: config.reportTemplates, reportDefaults: config.reportDefaults });
    if (this.isAdmin && !this.hasSharedCredentials) Object.assign(personal, { sftpPassword: this.personal.sftpPassword, sftpPrivateKey: this.personal.sftpPrivateKey });
    await this.writePersonal(personal);
  }
  async saveInstitutionTemplates(templates: ReportTemplate[]): Promise<void> {
    await this.requireAdmin();
    await this.writeInstitution({ ...this.institution, institutionalTemplates: this.normalizeTemplates(templates) });
  }
  async saveSftp(config: AppConfig): Promise<void> {
    await this.requireAdmin();
    await this.writeInstitution({ ...this.institution, ...this.sftpMetadata(config),
      sftpPassword: config.sftpPassword || '', sftpPrivateKey: config.sftpPrivateKey || '',
      institutionalTemplates: this.institutionalTemplates });
    // Shared credentials are published only through an explicit administrator save.
    // Remove legacy private copies, and never put credentials in the browser fallback.
    await this.writePersonal(this.normalizeConfig({ reportTemplates: this.personal.reportTemplates, reportDefaults: this.personal.reportDefaults }));
  }
  private async requireAdmin(): Promise<void> {
    await this.load();
    if (!this.isAdmin) throw new Error(tr('m627'));
    if (!this.institutionLoaded && this.canUseCloudSettings()) throw new Error(tr('m633'));
  }
  private async writeInstitution(config: AppConfig): Promise<void> {
    if (!this.canUseCloudSettings()) throw new Error(tr('m633'));
    // CloudAppConfigService enforces administrator writes in Alma as well.
    this.checkResponse(await this.central.set(config).pipe(timeout(this.SETTINGS_TIMEOUT_MS)).toPromise());
    this.institution = config;
    this.institutionLoaded = true;
  }
  private async writePersonal(personal: AppConfig): Promise<void> {
    if (this.canUseCloudSettings()) this.checkResponse(await this.settings.set(personal).pipe(timeout(this.SETTINGS_TIMEOUT_MS)).toPromise());
    this.personal = personal;
    this.writeFallback(personal);
  }
  private checkResponse(response: any): void {
    if (response?.success === false) throw new Error(response.error || tr('m633'));
  }
  private sftpMetadata(config: AppConfig): AppConfig {
    const result: AppConfig = {};
    for (const key of ['sftpHost', 'sftpPort', 'sftpUsername', 'sftpPath', 'sftpBackendUrl']) {
      if (config[key] !== undefined) result[key] = config[key];
    }
    return result;
  }
  private canUseCloudSettings(): boolean { return typeof window !== 'undefined' && window.parent !== window; }
  private normalizeConfig(config: AppConfig): AppConfig {
    const { batchSize: _legacyBatchSize, ...settings } = config as AppConfig & { batchSize?: unknown };
    return { ...settings, sftpBackendUrl: this.normalizeBackendUrl(config.sftpBackendUrl),
      reportTemplates: this.normalizeTemplates(config.reportTemplates), reportDefaults: this.normalizeReportDefaults(config.reportDefaults, true) };
  }

  private normalizeBackendUrl(url: string | undefined): string | undefined {
    if (!url) return url;
    const trimmed = url.trim();
    if (/^https?:\/\/(localhost|127\.0\.0\.1):3001\/api\/upload(-batch)?\/?$/i.test(trimmed)) {
      return '/api/upload';
    }
    return trimmed;
  }

  private normalizeTemplates(templates: ReportTemplate[] | undefined): ReportTemplate[] {
    if (!Array.isArray(templates)) return [];
    return expandLegacyTemplates(templates)
      .filter(t => t && t.title && (t.fields || t.calculatedColumns?.length || t.options?.includeLeader || t.options?.includeNetworkZoneId || t.options?.comparisonEnabled))
      .map<ReportTemplate>(t => ({
        id: String(t.id || this.createTemplateId()),
        title: String(t.title),
        titleKey: typeof t.titleKey === 'string' && /^m5[23][0-9]$/.test(t.titleKey) ? t.titleKey : undefined,
        description: String(t.description || ''),
        contentType: templateType(t),
        filterTree: t.filterTree,
        fields: String(t.fields || ''),
        excludedFields: Array.isArray(t.excludedFields) ? t.excludedFields.filter(value => typeof value === 'string') : [],
        options: this.normalizeReportDefaults(t.options),
        calculatedColumns: Array.isArray(t.calculatedColumns)
          ? t.calculatedColumns
              .filter(col => col && col.label && col.expression)
              .map(col => ({
                id: String(col.id || this.createTemplateId()),
                label: String(col.label),
                expression: String(col.expression),
              }))
          : [],
        filters: Array.isArray(t.filters)
          ? t.filters
              .filter(filter => filter && filter.tag && filter.operator)
              .map(filter => ({
                id: String(filter.id || this.createTemplateId()),
                enabled: filter.enabled !== false,
                joinWith: filter.joinWith === 'OR' ? 'OR' : 'AND',
                group: String(filter.group || ''),
                tag: String(filter.tag),
                subfields: String(filter.subfields || ''),
                indicators: String(filter.indicators || ''),
                operator: filter.operator,
                value: String(filter.value || ''),
                start: filter.start ?? null,
                end: filter.end ?? null,
                repeatMin: filter.repeatMin ?? null,
                matchMode: filter.matchMode === 'all' || filter.matchMode === 'joined' ? filter.matchMode : 'any',
              }))
          : [],
      })).map(template => ({ ...template, filterTree: normalizeFilterTree(template.filterTree, template.filters) || undefined }));
  }

  private normalizeReportDefaults(defaults: AppConfig['reportDefaults'], isGlobalDefaults = false): AppConfig['reportDefaults'] {
    if (!defaults || typeof defaults !== 'object') return {};
    const maxRows = Number(defaults.maxRowsPerFile);
    return {
      filterGroupsJoin: defaults.filterGroupsJoin === 'OR' ? 'OR' : 'AND',
      holdingsMode: !isGlobalDefaults && defaults.holdingsMode === 'all' ? 'all' : 'members',
      reportMode: ['rows', 'unique', 'frequency', 'duplicates'].includes(defaults.reportMode) ? defaults.reportMode : 'rows',
      analysisColumn: Math.max(0, Math.floor(Number(defaults.analysisColumn) || 0)),
      analysisField: typeof defaults.analysisField === 'string' ? defaults.analysisField : undefined,
      comparisonEnabled: defaults.comparisonEnabled === true,
      comparisonLeft: isGlobalDefaults && defaults.comparisonLeft === '264c' && defaults.comparisonRight === '260c' ? '008[7-10]' : String(defaults.comparisonLeft || '008[7-10]'),
      comparisonRight: isGlobalDefaults && defaults.comparisonLeft === '264c' && defaults.comparisonRight === '260c' ? '264c' : String(defaults.comparisonRight || '264c'),
      differencesOnly: defaults.differencesOnly === true,
      outputFormat: ['csv', 'tsv', 'txt'].includes(defaults.outputFormat) ? defaults.outputFormat : 'csv',
      includeIndicators: defaults.includeIndicators === true,
      subfieldSep: defaults.subfieldSep ?? ' ',
      multiSep: defaults.multiSep || ';',
      skipEmptyRows: defaults.skipEmptyRows !== false,
      includeLeader: defaults.includeLeader === true,
      includeNetworkZoneId: defaults.includeNetworkZoneId === true,
      includeStats: defaults.includeStats === true,
      maxRowsPerFile: Number.isFinite(maxRows) ? Math.max(10, Math.min(MAX_ROWS_PER_FILE, maxRows)) : 1000,
    };
  }

  private clearLegacyCredentials(): void {
    // The old unscoped cache cannot be attributed safely to the current Alma user.
    for (const storage of [localStorage, sessionStorage]) {
      try {
        const raw = storage.getItem('alma_informes_v2_config');
        if (!raw) continue;
        const legacy = JSON.parse(raw);
        delete legacy.sftpPassword; delete legacy.sftpPrivateKey;
        storage.setItem('alma_informes_v2_config', JSON.stringify(legacy));
      } catch { }
    }
  }
  private readStorage(storage: Storage): AppConfig | null {
    try {
      const raw = storage.getItem(this.STORAGE_KEY);
      return raw ? JSON.parse(raw) as AppConfig : null;
    } catch {
      return null;
    }
  }

  private writeFallback(config: AppConfig): void {
    const safe: AppConfig = { reportTemplates: config.reportTemplates, reportDefaults: config.reportDefaults };
    const raw = JSON.stringify(safe);
    try { localStorage.setItem(this.STORAGE_KEY, raw); } catch { }
    try { sessionStorage.setItem(this.STORAGE_KEY, raw); } catch { }
  }

  private hasMeaningfulConfig(config: AppConfig): boolean {
    return !!(
      config.sftpHost ||
      config.sftpUsername ||
      config.sftpBackendUrl ||
      (config.reportDefaults && Object.keys(config.reportDefaults).length) ||
      (config.reportTemplates && config.reportTemplates.length)
    );
  }

  private createTemplateId(): string {
    return `custom_${Date.now()}_${Math.round(Math.random() * 100000)}`;
  }
}
