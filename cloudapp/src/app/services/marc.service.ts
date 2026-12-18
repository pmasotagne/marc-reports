import { Injectable } from '@angular/core';
import type { FieldSpec, MarcDatafield, MarcRecord, OutputFormat, ReportOptions, ReportRow } from '../models/types';
@Injectable({ providedIn: 'root' })
export class MarcService {
    // ── Presets ─────────────────────────────────────────────────
    readonly PRESETS: Record<string, {
        label: string;
        value: string;
        contentType: string;
    }> = {
        basic: { contentType: 'BIB', label: 'm520', value: '245$a$b$n$p\n100$a$b$c$d\n110$a$b\n111$a$c$d\n700$a$b$c$d' },
        isbn: { contentType: 'BIB', label: 'm521', value: '020$a$z\n022$a$z\n024$a$2\n028$a$b\n035$a$z' },
        publication: { contentType: 'BIB', label: 'm522', value: '008\n264$a$b$c\n300$a$b$c\n336$a$b\n337$a$b\n338$a$b' },
        subjects: { contentType: 'BIB', label: 'm523', value: '650$a$v$x$y$z\n600$a$b$c$d$v$x$y$z\n610$a$b$v$x$y$z\n651$a$v$x$y$z\n655$a$v$x$y$z' },
        urls: { contentType: 'BIB', label: 'm524', value: '856$u$y$z\n506$a$f$u\n540$a$c$u' },
        holdings: { contentType: 'IEP', label: 'm525', value: '852$a$b$c$h$i$j$k$m$t' },
        holdingsSummary: { contentType: 'IEP', label: 'm526', value: '852$b$c$h$i\n866$a$z\n867$a$z\n868$a$z' },
        holdingsDetailed: { contentType: 'IEP', label: 'm527', value: '853\n854\n855\n863\n864\n865' },
        holdingsHistory: { contentType: 'IEP', label: 'm528', value: '541\n561\n563\n583' },
        holdingsNotes: { contentType: 'IEP', label: 'm529', value: '852$x$z\n856$u$y$z\n866$x$z\n867$x$z\n868$x$z' },
        authority: { contentType: 'AUTH', label: 'm530', value: '100\n110\n111\n130\n150\n151\n155' },
        authorityVariants: { contentType: 'AUTH', label: 'm531', value: '400\n410\n411\n430\n450\n451\n455' },
        authorityRelated: { contentType: 'AUTH', label: 'm532', value: '500\n510\n511\n530\n550\n551\n555' },
        authoritySources: { contentType: 'AUTH', label: 'm533', value: '667$a\n670$a$b$u\n675$a\n678$a$b$u' },
        controlAuthorities: { contentType: 'AUTH', label: 'm534', value: '001\n003\n005\n008\n010$a\n024$a$2\n035$a$z\n040$a$b$c$d$e' },
    };
    get presetKeys(): string[] { return Object.keys(this.PRESETS); }
    isValidFieldTag(tag: string): boolean {
        return /^\d[\d?]{2}$/.test(tag);
    }
    isControlFieldTag(tag: string): boolean {
        return /^00[\d?]$/.test(tag);
    }
    expandFieldSpec(spec: FieldSpec, tags: string[]): FieldSpec[] {
        if (!this.isValidFieldTag(spec.tag))
            return [];
        return [...new Set(tags)]
            .filter(tag => /^\d{3}$/.test(tag) && [...spec.tag].every((char, i) => char === '?' || char === tag[i]))
            .sort()
            .map(tag => ({ ...spec, tag }));
    }
    resolveFieldSpecs(specs: FieldSpec[], tags: string[]): FieldSpec[] {
        const resolved: FieldSpec[] = [];
        const seen = new Set<string>();
        for (const spec of specs) {
            const fields = spec.tag.includes('?') ? this.expandFieldSpec(spec, tags) : [spec];
            for (const field of fields) {
                const normalized = { ...field, subfields: this.isControlFieldTag(field.tag) ? null : field.subfields };
                const key = this.specLabel(normalized);
                if (!seen.has(key)) {
                    seen.add(key);
                    resolved.push(normalized);
                }
            }
        }
        return resolved;
    }
    // ── Specification parsing ───────────────────────────────
    parseFieldSpecs(raw: string): FieldSpec[] {
        return raw
            .split('\n')
            .map(l => l.trim())
            .filter(l => l.length > 0 && !l.startsWith('#'))
            .reduce<FieldSpec[]>((acc, line) => {
            const clean = line.replace(/\s+/g, '');
            const parts = clean.split('$');
            const tag = parts[0].trim();
            if (!this.isValidFieldTag(tag))
                return acc;
            const subfields = parts
                .slice(1)
                .map(p => p.trim().toLowerCase())
                .filter(p => p.length === 1 && /^[a-z0-9]$/.test(p));
            const normalizedSubfields = this.isControlFieldTag(tag) ? [] : subfields;
            // Avoid exact duplicates
            const key = tag + (normalizedSubfields.length ? '_' + normalizedSubfields.join('') : '_all');
            if (acc.some(s => (s.tag + (s.subfields ? '_' + s.subfields.join('') : '_all')) === key)) {
                return acc;
            }
            acc.push({ tag, subfields: normalizedSubfields.length > 0 ? normalizedSubfields : null });
            return acc;
        }, []);
    }
    specLabel(spec: FieldSpec): string {
        return spec.tag + (spec.subfields ? '$' + spec.subfields.join('$') : '');
    }
    // ── Value extraction ─────────────────────────────────────
    private extractFieldValue(field: MarcDatafield, spec: FieldSpec, opts: ReportOptions): string {
        const parts: string[] = [];
        if (spec.subfields !== null) {
            // Collect values in the order specified by the user rather than record order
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
    extractMarcData(record: MarcRecord, specs: FieldSpec[], opts: ReportOptions): string[] {
        const resolved = specs.some(spec => spec.tag.includes('?'))
            ? this.resolveFieldSpecs(specs, [...record.controlfields.map(field => field.tag), ...record.datafields.map(field => field.tag)])
            : specs;
        return resolved.map(spec => {
            if (this.isControlFieldTag(spec.tag)) {
                return record.controlfields
                    .filter(f => f.tag === spec.tag && f.value.trim())
                    .map(f => f.value.trim())
                    .join(opts.multiSep);
            }
            const matching = record.datafields.filter(f => f.tag === spec.tag);
            const occurrences = matching
                .map(f => this.extractFieldValue(f, spec, opts))
                .filter(v => v.length > 0);
            return occurrences.join(opts.multiSep);
        });
    }
    // ── Output file construction ───────────────────────
    private getDelimiter(format: OutputFormat): string {
        if (format === 'tsv')
            return '\t';
        if (format === 'txt')
            return '|';
        return ',';
    }
    private escapeCsv(val: string, delim: string): string {
        const s = String(val ?? '');
        if (s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
            return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
    }
    buildTable(headers: string[], rows: string[][], format: OutputFormat): string {
        const delim = this.getDelimiter(format);
        return [headers, ...rows].map(row => row.map(value => this.escapeCsv(value, delim)).join(delim)).join('\r\n');
    }
    buildOutput(rows: ReportRow[], specs: FieldSpec[], format: OutputFormat, includeLeader = false, includeNetworkZoneId = false, extraHeaders: string[] = [], includeHoldingId = false): string {
        const delim = this.getDelimiter(format);
        const esc = (v: string) => this.escapeCsv(v, delim);
        const marcCols = specs.filter(s => (s as any).tag !== 'LEADER').map(s => this.specLabel(s));
        const headers = [
            'MMS_ID', 'TIPUS', 'TITOL',
            ...(includeHoldingId ? ['HOLDING_ID'] : []),
            ...(includeNetworkZoneId ? ['NZ_MMS_ID'] : []),
            ...(includeLeader ? ['LEADER'] : []),
            ...marcCols,
            ...extraHeaders,
        ];
        const lines: string[] = [headers.map(esc).join(delim)];
        rows.forEach(r => {
            const nzVal = includeNetworkZoneId ? [esc(r.network_zone_mms_id ?? '')] : [];
            const leaderVal = includeLeader ? [esc((r as any)._leader ?? '')] : [];
            const cols = [esc(r.mms_id), esc(r.rec_type), esc(r.title), ...(includeHoldingId ? [esc(r.holding_id || '')] : []), ...nzVal, ...leaderVal, ...r.values.map(esc)];
            lines.push(cols.join(delim));
        });
        return lines.join('\r\n');
    }
}
