import { Component } from '@angular/core';
import { AppService } from './app.service';
import { I18nService } from './i18n/i18n.service';

@Component({
  selector: 'app-root',
  template: `<header class="app-toolbar">
    <a routerLink="/config">{{ 'm210' | appTranslate }}</a>
  </header><cloudapp-alert></cloudapp-alert><router-outlet></router-outlet>`,
  styles: [`.app-toolbar { display: flex; align-items: center; justify-content: flex-start; gap: .6rem; padding: .5rem 0; flex-wrap: wrap; font-size: .85rem; }
    .app-toolbar a { color: #008080; }`]
})
export class AppComponent {
  constructor(private appService: AppService, public i18n: I18nService) { }
}
