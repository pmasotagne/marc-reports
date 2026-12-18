import { Injectable, Pipe, PipeTransform } from '@angular/core';
import ca from './ca.json';
import en from './en.json';
import es from './es.json';

export type Language = 'ca' | 'en' | 'es';
const catalogs: Record<Language, Record<string, string>> = { ca, en, es };
function supported(value: string): Language {
  const code = String(value || '').toLowerCase().split(/[-_]/)[0];
  return ['ca', 'en', 'es'].includes(code) ? code as Language : 'en';
}

let active: Language = 'en';

export function tr(key: string, params: Record<string, unknown> = {}): string {
  const message = catalogs[active][key] ?? catalogs.ca[key] ?? String(key ?? '');
  return message.replace(/\{(p\d+)\}/g, (match, name) => params[name] == null ? match : String(params[name]));
}

@Injectable({ providedIn: 'root' })
export class I18nService {
  constructor() { this.updateDocument(); }
  private updateDocument(): void {
    if (typeof document !== 'undefined') { document.documentElement.lang = active; document.title = tr('m507'); }
  }
  get language(): Language { return active; }
  get locale(): string { return active; }
  followAlmaLanguage(value: string): void {
    active = supported(value);
    this.updateDocument();
  }
}

@Pipe({ name: 'appTranslate', pure: false })
export class AppTranslatePipe implements PipeTransform {
  transform(key: string, params?: Record<string, unknown>): string { return tr(key, params); }
}
