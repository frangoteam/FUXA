import { HTTP_INTERCEPTORS, HttpEvent, HttpHandler, HttpInterceptor, HttpRequest, HttpResponse } from '@angular/common/http';
import { Injectable, Injector } from '@angular/core';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';

import { TagUnauthorizedNotifierService } from '../_services/tag-unauthorized-notifier.service';

/**
 * Read from any server response the not authorized tags (header 'x-fuxa-unauthorized'),
 * the body is unchanged, and pass them to the notifier that shows the summary.
 */
@Injectable()
export class TagUnauthorizedInterceptor implements HttpInterceptor {

    constructor(private injector: Injector) {
    }

    intercept(req: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
        return next.handle(req).pipe(
            tap((event: HttpEvent<any>) => {
                if (event instanceof HttpResponse) {
                    const info = event.headers?.get(TagUnauthorizedNotifierService.HEADER);
                    if (info) {
                        this.injector.get(TagUnauthorizedNotifierService).reportFromHeader(info);
                    }
                }
            })
        );
    }
}

export const tagUnauthorizedInterceptorProvider = { provide: HTTP_INTERCEPTORS, useClass: TagUnauthorizedInterceptor, multi: true };
