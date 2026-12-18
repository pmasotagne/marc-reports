import { tr } from '../i18n/i18n.service';

export const MAX_ROWS_PER_FILE = 20000;

export function rowsPerFileError(value: unknown): string {
    if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '')
        return tr('m600');
    const rows = Number(value);
    return Number.isInteger(rows) && rows >= 10 && rows <= MAX_ROWS_PER_FILE ? '' : tr('m600');
}
