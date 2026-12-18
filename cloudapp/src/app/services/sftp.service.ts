import { tr } from '../i18n/i18n.service';
import { Injectable } from '@angular/core';
import type { GeneratedFile, ListResponse, SftpBackendParams, SftpConfig, UploadBatchResponse } from '../models/types';

export class SftpBackendError extends Error {
    constructor(message: string, public readonly status: number) {
        super(message);
        // Restore the subclass prototype when TypeScript targets ES5 built-in Error.
        Object.setPrototypeOf(this, SftpBackendError.prototype);
        this.name = 'SftpBackendError';
    }
}

@Injectable({
    providedIn: 'root'
})
export class SftpService {
    private backendUrl(base: string, suffix: string): string {
        const cleanBase = base.trim()
            .replace(/\/upload(-batch)?\/?$/, '')
            .replace(/\/$/, '');
        if (/\.php$/i.test(cleanBase)) {
            return `${cleanBase}?route=${suffix.replace(/^\//, '')}`;
        }
        return `${cleanBase}${suffix}`;
    }
    private clean(value: string | undefined): string {
        return (value ?? '').trim();
    }
    private buildSftpParams(cfg: Partial<SftpConfig>): SftpBackendParams {
        return {
            host: this.clean(cfg.sftpHost),
            port: cfg.sftpPort ?? 22,
            username: this.clean(cfg.sftpUsername),
            password: this.clean(cfg.sftpPassword) || undefined,
            privateKey: this.clean(cfg.sftpPrivateKey) || undefined,
            path: this.clean(cfg.sftpPath) || '/',
        };
    }
    private async request<T>(url: string, body: unknown): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 120000);
        try {
            const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body), signal: controller.signal });
            const data = await response.json();
            if (!response.ok)
                throw new SftpBackendError(data.error || tr("m404", { p0: response.status }), response.status);
            return data as T;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async testConnection(cfg: Partial<SftpConfig>): Promise<{
        success: boolean;
        message: string;
    }> {
        const testUrl = this.backendUrl(cfg.sftpBackendUrl ?? '', '/test');
        const sftp = this.buildSftpParams(cfg);
        const data = await this.request<{
            success: boolean;
            message?: string;
            error?: string;
        }>(testUrl, sftp);
        return {
            success: data.success,
            message: data.success ? (data.message ?? 'OK') : (data.error ?? tr("m346")),
        };
    }
    async listRemoteFiles(cfg: Partial<SftpConfig>): Promise<ListResponse> {
        const listUrl = this.backendUrl(cfg.sftpBackendUrl ?? '', '/list');
        return this.request<ListResponse>(listUrl, { sftp: this.buildSftpParams(cfg) });
    }
    async uploadBatch(files: GeneratedFile[], cfg: Partial<SftpConfig>): Promise<UploadBatchResponse> {
        const batchUrl = this.backendUrl(cfg.sftpBackendUrl ?? '', '/upload-batch');
        return this.request<UploadBatchResponse>(batchUrl, {
            sftp: this.buildSftpParams(cfg), files: files.map(file => ({ name: file.name, content: file.content })),
        });
    }
    async uploadSingle(file: GeneratedFile, cfg: Partial<SftpConfig>): Promise<{
        success: boolean;
        error?: string;
    }> {
        const uploadUrl = this.backendUrl(cfg.sftpBackendUrl ?? '', '/upload');
        return this.request<{
            success: boolean;
            error?: string;
        }>(uploadUrl, {
            sftp: this.buildSftpParams(cfg), file: { name: file.name, content: file.content },
        });
    }
    async uploadAllFiles(files: GeneratedFile[], cfg: Partial<SftpConfig>, onProgress: (name: string, ok: boolean, idx: number, total: number) => void): Promise<{
        successCount: number;
        totalCount: number;
    }> {
        try {
            const result = await this.uploadBatch(files, cfg);
            if (!Array.isArray(result.results) || result.results.length !== files.length ||
                !files.every(file => result.results.filter(item => item.name === file.name).length === 1)) {
                throw new Error(tr("m405"));
            }
            const successCount = result.results.filter(item => item.success).length;
            files.forEach((file, i) => onProgress(file.name, result.results.find(item => item.name === file.name).success, i, files.length));
            return { successCount, totalCount: files.length };
        }
        catch {
            let successCount = 0;
            for (let i = 0; i < files.length; i++) {
                const f = files[i];
                try {
                    const r = await this.uploadSingle(f, cfg);
                    if (r.success)
                        successCount++;
                    onProgress(f.name, r.success, i, files.length);
                }
                catch {
                    onProgress(f.name, false, i, files.length);
                }
            }
            return { successCount, totalCount: files.length };
        }
    }
}
