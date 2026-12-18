import { Injectable } from '@angular/core';
import { CloudAppEventsService, InitService } from '@exlibris/exl-cloudapp-angular-lib';
import { take } from 'rxjs/operators';
import { I18nService } from './i18n/i18n.service';

@Injectable({ providedIn: 'root' })
export class AppService {
  constructor(initService: InitService, events: CloudAppEventsService, i18n: I18nService) {
    events.getInitData().pipe(take(1)).subscribe({ next: data => i18n.followAlmaLanguage(data.lang), error: () => i18n.followAlmaLanguage('en') });
  }
}
