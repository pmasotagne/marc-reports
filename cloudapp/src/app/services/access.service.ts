import { Injectable } from '@angular/core';
import { CloudAppEventsService } from '@exlibris/exl-cloudapp-angular-lib';
import { take } from 'rxjs/operators';

@Injectable({ providedIn: 'root' })
export class AccessService {
    isAdmin = false;
    identity = '';
    readonly ready: Promise<void>;
    constructor(events: CloudAppEventsService) {
        this.ready = events.getInitData().pipe(take(1)).toPromise().then(data => {
            if (!data?.instCode || !data.user?.primaryId) return;
            this.identity = encodeURIComponent(data.instCode) + ':' + encodeURIComponent(data.user.primaryId);
            this.isAdmin = data.user.isAdmin === true;
        }).catch(() => undefined);
    }
}
