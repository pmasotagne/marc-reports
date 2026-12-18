import { tr } from '../i18n/i18n.service';
import { Injectable } from '@angular/core';
import { CloudAppRestService } from '@exlibris/exl-cloudapp-angular-lib';
import { Observable, of } from 'rxjs';
import { catchError, map, timeout } from 'rxjs/operators';
import type { AlmaSetsResponse, AlmaSetMembersResponse, AlmaSetRaw, AlmaSet, AlmaSetMember, ContentType, MarcRecord, MarcDatafield, MarcSubfield, MarcControlfield } from '../models/types';
const WORKER_COUNT = 10;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRIES = 2;
const RETRY_DELAYS = [800, 3000];
const PROGRESS_THROTTLE = 25;
@Injectable({ providedIn: 'root' })
export class AlmaApiService {
    constructor(private restService: CloudAppRestService) { }
    // ── HTTP ─────────────────────────────────────────────────────────────────
    private call$<T>(path: string): Observable<T> {
        return this.restService.call<T>(path).pipe(timeout(REQUEST_TIMEOUT_MS));
    }
    private getStatus(err: any): number {
        if (err?.name === 'TimeoutError')
            return 408;
        return typeof err?.status === 'number' ? err.status : 0;
    }
    private isRetriable(status: number): boolean {
        return status === 408 || status === 429 || status === 503 || status === 504 || status === 0;
    }
    private async fetch<T>(path: string, required = false): Promise<T | null> {
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            try {
                return await new Promise<T>((resolve, reject) => {
                    this.call$<T>(path).subscribe({ next: resolve, error: reject });
                });
            }
            catch (err: any) {
                const status = this.getStatus(err);
                if (this.isRetriable(status) && attempt < MAX_RETRIES) {
                    await this.sleep(RETRY_DELAYS[attempt]);
                    continue;
                }
                if (status !== 404)
                    console.warn(tr("m394", { p0: status, p1: path }));
                if (required)
                    throw new Error(tr("m395", { p0: path, p1: status }));
                return null;
            }
        }
        return null;
    }
    // ── Normalizers ────────────────────────────────────────────────────────
    private str(val: any): string {
        if (val === null || val === undefined)
            return '';
        return typeof val === 'string' ? val : (val.value ?? '');
    }
    private num(val: any): number {
        if (val === null || val === undefined)
            return 0;
        const raw = typeof val === 'object' ? (val.value ?? val['#text'] ?? val._) : val;
        if (typeof raw === 'number')
            return Number.isFinite(raw) ? raw : 0;
        const normalized = String(raw ?? '').replace(/\./g, '').replace(/,/g, '').trim();
        const match = normalized.match(/\d+/);
        return match ? parseInt(match[0], 10) || 0 : 0;
    }
    normArr<T>(v: T | T[] | null | undefined): T[] {
        return v == null ? [] : Array.isArray(v) ? v : [v];
    }
    private normCt(raw: string): string {
        const u = raw.toUpperCase();
        if (u === 'BIB_MMS' || u.startsWith('BIB'))
            return 'BIB';
        // IEP remains an internal template category for holdings. Alma's raw IEP means physical titles.
        if (u === 'IEP') return 'BIB';
        if (u === 'HOLDING' || u.startsWith('HOLD')) return 'IEP';
        if (u.startsWith('AUTH'))
            return 'AUTH';
        return u;
    }
    private mapSet(r: AlmaSetRaw): AlmaSet {
        const ct = this.str(r.content) || this.str(r.content_type);
        const memberCount = this.num(r.number_of_members ??
            r.member_count ??
            r.members_count ??
            r.members ??
            r.memberCount);
        return {
            id: this.str(r.id),
            name: r.name ?? '',
            description: r.description ?? '',
            type: this.str(r.type),
            contentType: this.normCt(ct) || 'BIB',
            status: this.str(r.status),
            memberCount,
        };
    }
    // ── Sets ──────────────────────────────────────────────────────────────────
    async fetchAllSets(): Promise<AlmaSet[]> {
        const all: AlmaSetRaw[] = [];
        let offset = 0;
        while (true) {
            const data = await this.fetch<AlmaSetsResponse>(`/conf/sets?limit=100&offset=${offset}&status=ACTIVE`, true);
            const page = data?.set ?? [];
            all.push(...page);
            const total = parseInt(String(data?.total_record_count ?? page.length), 10);
            if (page.length !== Math.min(100, Math.max(0, total - offset)))
                throw new Error(tr("m396"));
            if (offset + 100 >= total || !page.length)
                break;
            offset += 100;
        }
        return all.map(s => this.mapSet(s)).filter(s => ['BIB', 'IEP', 'AUTH'].includes(s.contentType));
    }
    async fetchSetMembersPage(setId: string, offset = 0, limit = 100): Promise<AlmaSetMembersResponse> {
        return await this.fetch<AlmaSetMembersResponse>(`/conf/sets/${encodeURIComponent(setId)}/members?limit=${limit}&offset=${offset}`, true) ?? { member: [], total_record_count: 0 };
    }
    async fetchAllMembers(setId: string, isCancelled: () => boolean, onProgress?: (count: number, total: number) => void): Promise<AlmaSetMember[]> {
        const first = await this.fetchSetMembersPage(setId, 0, 100);
        const members = [...(first.member ?? [])];
        const total = parseInt(String(first.total_record_count ?? members.length), 10);
        onProgress?.(members.length, total);
        if (total <= 100) {
            if (members.length !== total)
                throw new Error(tr("m397", { p0: members.length, p1: total }));
            return members;
        }
        const pages: number[] = [];
        for (let off = 100; off < total; off += 100)
            pages.push(off);
        for (let i = 0; i < pages.length; i += 10) {
            if (isCancelled())
                break;
            const results = await Promise.all(pages.slice(i, i + 10).map(off => this.fetchSetMembersPage(setId, off, 100)));
            results.forEach(r => members.push(...(r.member ?? [])));
            onProgress?.(members.length, total);
        }
        if (!isCancelled() && members.length !== total) {
            throw new Error(tr("m398", { p0: members.length, p1: total }));
        }
        return members;
    }
    // ── MARC parsing ──────────────────────────────────────────────────────────
    parseMarcBlock(data: any): {
        leader: string;
        datafields: MarcDatafield[];
        controlfields: MarcControlfield[];
    } {
        const xml = this.firstXmlValue(data?.anies);
        if (xml) {
            const normalized = xml.replace(/^\uFEFF/, '').replace(/^\s+/, '');
            if (normalized.charCodeAt(0) === 60) {
                return this.parseMarcXml(xml);
            }
        }
        const raw = data?.record ?? data;
        if (!raw || typeof raw !== 'object')
            return { leader: '', datafields: [], controlfields: [] };
        const datafields: MarcDatafield[] = this.normArr<any>(raw.datafield)
            .filter((f: any) => f?.tag)
            .map((f: any): MarcDatafield => ({
            tag: String(f.tag).padStart(3, '0'),
            ind1: f.ind1 ?? ' ', ind2: f.ind2 ?? ' ',
            subfield: this.normArr<any>(f.subfield)
                .filter((s: any) => s?.code !== undefined)
                .map((s: any): MarcSubfield => ({
                code: String(s.code),
                value: String(s['#text'] ?? s.value ?? s._ ?? ''),
            })),
        }));
        const controlfields: MarcControlfield[] = this.normArr<any>(raw.controlfield)
            .filter((c: any) => c?.tag)
            .map((c: any): MarcControlfield => ({
            tag: String(c.tag).padStart(3, '0'),
            value: String(c['#text'] ?? c.value ?? c._ ?? ''),
        }));
        return { leader: String(raw.leader ?? ''), datafields, controlfields };
    }
    private parseMarcXml(xml: string): {
        leader: string;
        datafields: MarcDatafield[];
        controlfields: MarcControlfield[];
    } {
        try {
            const doc = new DOMParser().parseFromString(xml, 'application/xml');
            if (doc.querySelector('parsererror'))
                return this.parseMarcXmlRegex(xml);
            const record = doc.querySelector('record') ?? doc.documentElement;
            const leader = record.querySelector('leader')?.textContent ?? '';
            const controlfields: MarcControlfield[] = [];
            record.querySelectorAll('controlfield').forEach(el => {
                const tag = el.getAttribute('tag');
                if (tag)
                    controlfields.push({ tag, value: el.textContent ?? '' });
            });
            const datafields: MarcDatafield[] = [];
            record.querySelectorAll('datafield').forEach(el => {
                const tag = el.getAttribute('tag');
                if (!tag)
                    return;
                const subfield: MarcSubfield[] = [];
                el.querySelectorAll('subfield').forEach(sf => {
                    const code = sf.getAttribute('code');
                    if (code)
                        subfield.push({ code, value: sf.textContent?.trim() ?? '' });
                });
                datafields.push({ tag, ind1: el.getAttribute('ind1') ?? ' ', ind2: el.getAttribute('ind2') ?? ' ', subfield });
            });
            if (!leader && controlfields.length === 0 && datafields.length === 0) {
                return this.parseMarcXmlRegex(xml);
            }
            return { leader, datafields, controlfields };
        }
        catch {
            return this.parseMarcXmlRegex(xml);
        }
    }
    private parseMarcXmlRegex(xml: string): {
        leader: string;
        datafields: MarcDatafield[];
        controlfields: MarcControlfield[];
    } {
        const leaderM = xml.match(/<[^:\s>]*:?leader\b[^>]*>([\s\S]*?)<\/[^:\s>]*:?leader>/i);
        const leader = leaderM ? this.decodeXmlText(leaderM[1]) : '';
        const controlfields: MarcControlfield[] = [];
        const cfRe = /<[^:\s>]*:?controlfield\b([^>]*)>([\s\S]*?)<\/[^:\s>]*:?controlfield>/gi;
        let m: RegExpExecArray | null;
        while ((m = cfRe.exec(xml)) !== null) {
            const tag = this.attrValue(m[1], 'tag');
            if (tag)
                controlfields.push({ tag, value: this.decodeXmlText(m[2]) });
        }
        const datafields: MarcDatafield[] = [];
        const dfRe = /<[^:\s>]*:?datafield\b([^>]*)>([\s\S]*?)<\/[^:\s>]*:?datafield>/gi;
        const sfRe = /<[^:\s>]*:?subfield\b([^>]*)>([\s\S]*?)<\/[^:\s>]*:?subfield>/gi;
        while ((m = dfRe.exec(xml)) !== null) {
            const [, attrs, inner] = m;
            const tag = this.attrValue(attrs, 'tag');
            if (!tag)
                continue;
            const subfield: MarcSubfield[] = [];
            let sm: RegExpExecArray | null;
            sfRe.lastIndex = 0;
            while ((sm = sfRe.exec(inner)) !== null) {
                const code = this.attrValue(sm[1], 'code');
                if (code)
                    subfield.push({ code, value: this.decodeXmlText(sm[2]).trim() });
            }
            datafields.push({
                tag,
                ind1: this.attrValue(attrs, 'ind1') || ' ',
                ind2: this.attrValue(attrs, 'ind2') || ' ',
                subfield,
            });
        }
        return { leader, datafields, controlfields };
    }
    private attrValue(attrs: string, name: string): string {
        const match = attrs.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*([\\\"\\\'])([\\s\\S]*?)\\1', 'i'));
        return match ? this.decodeXmlText(match[2]) : '';
    }
    private decodeXmlText(value: string): string {
        return String(value ?? '')
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&');
    }
    private extractTitle(dfs: MarcDatafield[]): string {
        const f = dfs.find(d => d.tag === '245');
        if (!f)
            return '';
        const a = f.subfield.find(s => s.code === 'a');
        const b = f.subfield.find(s => s.code === 'b');
        return (a?.value ?? '') + (b?.value ? ' ' + b.value : '');
    }
    // ── Record retrieval ──────────────────────────────────────────────
    private memberValue(member: AlmaSetMember, key: string): string {
        const value = (member as any)?.[key];
        if (value == null)
            return '';
        if (typeof value === 'string' || typeof value === 'number')
            return String(value);
        return String(value.value ?? '');
    }
    private memberRecordId(member: AlmaSetMember): string {
        return (this.memberValue(member, 'id') ||
            this.memberValue(member, 'mms_id') ||
            this.memberValue(member, 'bib_id') ||
            this.memberValue(member, 'holding_id'));
    }
    private anyValue(value: any): string {
        if (value == null)
            return '';
        if (typeof value === 'string' || typeof value === 'number')
            return String(value).trim();
        if (Array.isArray(value))
            return value.map(v => this.anyValue(v)).find(v => !!v) || '';
        if (typeof value === 'object') {
            return String(value.value ?? value['#text'] ?? value._ ?? '').trim();
        }
        return '';
    }
    private firstXmlValue(value: any): string {
        if (value == null)
            return '';
        if (typeof value === 'string')
            return value;
        if (Array.isArray(value))
            return value.map(v => this.firstXmlValue(v)).find(v => !!v) || '';
        if (typeof value === 'object') {
            const direct = this.firstXmlValue(value.value ?? value['#text'] ?? value._ ?? value.any ?? value.xml);
            if (direct)
                return direct;
        }
        return '';
    }
    private extractNetworkZoneMmsId(data: any): string {
        return this.anyValue(data?.originating_system_id ?? data?.originatingSystemId);
    }
    private parseHoldingLink(member: AlmaSetMember): {
        bibId: string;
        holdingId: string;
    } | null {
        const link = this.memberValue(member, 'link') || this.memberValue(member, 'url');
        const match = link.match(/\/bibs\/([^/?#]+)\/holdings\/([^/?#]+)/);
        if (!match)
            return null;
        return {
            bibId: decodeURIComponent(match[1]),
            holdingId: decodeURIComponent(match[2]),
        };
    }
    private async fetchSingleHoldingMarcRecord(bibId: string, holdingId: string, titleHint = ''): Promise<MarcRecord | null> {
        const holdingData = await this.fetch<any>(`/bibs/${encodeURIComponent(bibId)}/holdings/${encodeURIComponent(holdingId)}`);
        if (!holdingData)
            return null;
        const returnedId = this.anyValue(holdingData.holding_id);
        if (returnedId && returnedId !== holdingId) throw new Error(tr('m561', { p0: holdingId }));
        const { leader, datafields, controlfields } = this.parseMarcBlock(holdingData);
        return {
            mms_id: bibId,
            holding_id: holdingId,
            rec_type: 'holding' as const,
            title: this.anyValue(holdingData.call_number) || this.anyValue(holdingData.location?.desc ?? holdingData.location) || titleHint,
            leader, datafields, controlfields,
        };
    }
    private parseBibLink(member: AlmaSetMember): string {
        const link = this.memberValue(member, 'link') || this.memberValue(member, 'url');
        const match = link.match(/\/bibs\/([^/?#]+)/);
        return match && match[1] !== 'authorities' ? decodeURIComponent(match[1]) : '';
    }
    private holdingMemberIds(member: AlmaSetMember): { bibId: string; holdingId: string } {
        const linkIds = this.parseHoldingLink(member);
        const holdingId = this.memberValue(member, 'holding_id') || linkIds?.holdingId || this.memberValue(member, 'id') || this.memberValue(member, 'mms_id');
        const mmsId = this.memberValue(member, 'mms_id');
        const bibId = linkIds?.bibId || this.memberValue(member, 'bib_id') || this.parseBibLink(member) || (mmsId !== holdingId ? mmsId : '');
        if (!holdingId || !bibId || bibId === holdingId || (linkIds && this.memberValue(member, 'holding_id') && linkIds.holdingId !== this.memberValue(member, 'holding_id'))) {
            throw new Error(tr('m561', { p0: this.memberRecordId(member) || '?' }));
        }
        return { bibId, holdingId };
    }
    private async fetchHoldingMarcRecord(member: AlmaSetMember): Promise<MarcRecord | null> {
        const { bibId, holdingId } = this.holdingMemberIds(member);
        return this.fetchSingleHoldingMarcRecord(bibId, holdingId, this.memberValue(member, 'description'));
    }
    /** Member scope never substitutes a bibliographic record's first holding. */
    async fetchMemberRecords(member: AlmaSetMember, contentType: ContentType, holdingsMode: 'members' | 'all' = 'members'): Promise<MarcRecord[]> {
        if (contentType !== 'IEP' || holdingsMode !== 'all') {
            const record = await this.fetchMarcRecordForMember(member, contentType);
            if (!record) throw new Error(tr('m399'));
            this.assertMarc(record);
            return [record];
        }
        // Expansion must be explicit and use the parent bib, even when a member identifies one holding.
        const bibId = this.parseHoldingLink(member)?.bibId || this.memberValue(member, 'bib_id') ||
            this.parseBibLink(member) || this.memberValue(member, 'mms_id');
        if (!bibId || bibId === this.memberValue(member, 'holding_id')) throw new Error(tr('m561', { p0: this.memberRecordId(member) || '?' }));
        const holdings: any[] = [];
        let offset = 0;
        while (true) {
            const page = await this.fetch<any>(`/bibs/${encodeURIComponent(bibId)}/holdings?limit=100&offset=${offset}`, true);
            const items = this.normArr<any>(page?.holding);
            holdings.push(...items);
            const total = Number(page?.total_record_count ?? holdings.length);
            if (holdings.length >= total) break;
            if (!items.length) throw new Error(tr('m400'));
            offset += items.length;
        }
        if (!holdings.length) throw new Error(tr('m401'));
        const records: MarcRecord[] = [];
        const seen = new Set<string>();
        for (const holding of holdings) {
            const holdingId = this.anyValue(holding.holding_id ?? holding.id);
            if (!holdingId) throw new Error(tr('m400'));
            if (seen.has(holdingId)) continue;
            seen.add(holdingId);
            const record = await this.fetchSingleHoldingMarcRecord(bibId, holdingId, this.anyValue(holding.call_number));
            if (!record) throw new Error(tr('m402', { p0: holdingId }));
            this.assertMarc(record);
            records.push(record);
        }
        return records;
    }
    private assertMarc(record: MarcRecord): void {
        if (!record.leader && !record.controlfields.length && !record.datafields.length) {
            throw new Error(tr("m403"));
        }
    }
    private async fetchBibMarcRecord(mmsId: string): Promise<MarcRecord | null> {
        const data = await this.fetch<any>(`/bibs/${encodeURIComponent(mmsId)}`);
        if (!data)
            return null;
        const { leader, datafields, controlfields } = this.parseMarcBlock(data);
        return {
            mms_id: mmsId, rec_type: 'bib' as const,
            network_zone_mms_id: this.extractNetworkZoneMmsId(data),
            title: data.title ?? this.extractTitle(datafields),
            leader, datafields, controlfields,
        };
    }
    private async fetchAuthorityMarcRecord(authId: string): Promise<MarcRecord | null> {
        const data = await this.fetch<any>(`/bibs/authorities/${encodeURIComponent(authId)}`);
        if (!data)
            return null;
        const { leader, datafields, controlfields } = this.parseMarcBlock(data);
        return {
            mms_id: authId, rec_type: 'authority' as const,
            title: data.title ?? this.extractTitle(datafields),
            leader, datafields, controlfields,
        };
    }
    private async fetchMarcRecordForMember(member: AlmaSetMember, contentType: ContentType): Promise<MarcRecord | null> {
        if (contentType === 'IEP')
            return this.fetchHoldingMarcRecord(member);
        if (contentType === 'AUTH') return this.fetchAuthorityMarcRecord(this.memberRecordId(member));
        const id = this.memberValue(member, 'bib_id') || this.parseBibLink(member) || this.memberValue(member, 'mms_id') || this.memberRecordId(member);
        return id ? this.fetchBibMarcRecord(id) : null;
    }
    // ── Worker pool ───────────────────────────────────────────────────────
    async fetchAllRecords(members: AlmaSetMember[], contentType: ContentType, isCancelled: () => boolean, onProgress: (done: number, total: number, errors: number) => void, onRecord: (record: MarcRecord | null, idx: number) => void | Promise<void>): Promise<void> {
        const total = members.length;
        let nextIdx = 0;
        let done = 0;
        let errors = 0;
        let lastNotify = 0;
        const worker = async (): Promise<void> => {
            while (true) {
                if (isCancelled())
                    return;
                const idx = nextIdx++;
                if (idx >= total)
                    return;
                let record: MarcRecord | null = null;
                let failed = false;
                for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
                    try {
                        record = await this.fetchMarcRecordForMember(members[idx], contentType);
                        break;
                    }
                    catch (err: any) {
                        const status = this.getStatus(err);
                        if (this.isRetriable(status) && attempt < MAX_RETRIES) {
                            await this.sleep(RETRY_DELAYS[attempt]);
                            continue;
                        }
                        failed = true;
                        errors++;
                        break;
                    }
                }
                if (!record && !failed)
                    errors++;
                await onRecord(record, idx);
                done++;
                if (done - lastNotify >= PROGRESS_THROTTLE || done === total) {
                    lastNotify = done;
                    onProgress(done, total, errors);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(WORKER_COUNT, total) }, () => worker()));
    }
    // Preview: retrieve the first N records sequentially to limit the load
    async fetchPreviewRecords(members: AlmaSetMember[], contentType: ContentType, count: number): Promise<MarcRecord[]> {
        const records: MarcRecord[] = [];
        const slice = members.slice(0, count);
        for (const m of slice) {
            try {
                const r = await this.fetchMarcRecordForMember(m, contentType);
                if (r)
                    records.push(r);
            }
            catch { /* Ignore the error */ }
        }
        return records;
    }
    async fetchRecord(member: AlmaSetMember, contentType: ContentType): Promise<MarcRecord | null> {
        return this.fetchMarcRecordForMember(member, contentType);
    }
    private sleep(ms: number): Promise<void> {
        return new Promise(r => setTimeout(r, ms));
    }
}
