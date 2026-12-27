import { Injectable, Injector } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { MatSnackBar, MatSnackBarRef, TextOnlySnackBar } from '@angular/material/snack-bar';
import { ProjectService } from './project.service';

/** Not authorized tags reported by the server (REST header or socket message field) */
export interface TagUnauthorizedInfo {
    read?: string[];
    write?: string[];
}

type AccessType = 'read' | 'write';

/**
 * Collect the not authorized tags reported by the server from any request (REST header
 * 'x-fuxa-unauthorized' or socket 'unauthorized' field) and show a single snackbar with
 * the summary of the tag names, that remains until the user closes it.
 * Read: each tag is notified once until reset (user change), values are refreshed often.
 * Write: notified every time, it is an explicit user action.
 */
@Injectable({
    providedIn: 'root'
})
export class TagUnauthorizedNotifierService {

    static readonly HEADER = 'x-fuxa-unauthorized';
    /** Time to collect the reports before to show the summary */
    static readonly COLLECT_DELAY = 1000;
    /** Max tag names listed for each access type */
    static readonly MAX_NAMES = 5;

    private pending = { read: new Set<string>(), write: new Set<string>() };
    private notifiedRead = new Set<string>();
    private timer: ReturnType<typeof setTimeout> = null;
    /** Snackbar currently open and the tags listed, new reports are merged until it is closed */
    private snackRef: MatSnackBarRef<TextOnlySnackBar> = null;
    private shown = { read: new Set<string>(), write: new Set<string>() };

    constructor(
        private injector: Injector,
        private translateService: TranslateService,
        private snackBar: MatSnackBar) {
    }

    /** Report the not authorized tags */
    report(info: TagUnauthorizedInfo) {
        if (!info) {
            return;
        }
        (info.read || []).forEach(id => {
            if (id && !this.notifiedRead.has(id)) {
                this.pending.read.add(id);
            }
        });
        (info.write || []).forEach(id => {
            if (id) {
                this.pending.write.add(id);
            }
        });
        if ((this.pending.read.size || this.pending.write.size) && !this.timer) {
            this.timer = setTimeout(() => this.flush(), TagUnauthorizedNotifierService.COLLECT_DELAY);
        }
    }

    /** Report from the response header value (URI encoded JSON) */
    reportFromHeader(value: string) {
        if (!value) {
            return;
        }
        try {
            this.report(JSON.parse(decodeURIComponent(value)));
        } catch (err) {
            console.error(`${TagUnauthorizedNotifierService.HEADER} parse error: ${err}`);
        }
    }

    /** Clear the already notified tags and close the snackbar, to call by user change */
    reset() {
        this.notifiedRead.clear();
        this.pending.read.clear();
        this.pending.write.clear();
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.snackRef?.dismiss();
    }

    private flush() {
        this.timer = null;
        if (!this.pending.read.size && !this.pending.write.size) {
            return;
        }
        // snackbar still open and nothing new to add (ex. the user repeats the same not authorized set):
        // keep it as it is, the write is notified again only after the user closed it
        const hasNew = Array.from(this.pending.read).some(id => !this.shown.read.has(id)) ||
            Array.from(this.pending.write).some(id => !this.shown.write.has(id));
        if (this.snackRef && !hasNew) {
            this.pending.read.clear();
            this.pending.write.clear();
            return;
        }
        this.pending.read.forEach(id => {
            this.notifiedRead.add(id);
            this.shown.read.add(id);
        });
        this.pending.write.forEach(id => this.shown.write.add(id));
        this.pending.read.clear();
        this.pending.write.clear();

        const texts = this.translateService.instant(['msg.tags-read-unauthorized', 'msg.tags-write-unauthorized', 'dlg.ok']);
        const lines = [];
        if (this.shown.read.size) {
            lines.push(this.format(texts['msg.tags-read-unauthorized'], 'read'));
        }
        if (this.shown.write.size) {
            lines.push(this.format(texts['msg.tags-write-unauthorized'], 'write'));
        }
        // no duration: the snackbar remains until the user clicks OK
        const snackRef = this.snackBar.open(lines.join('\n'), texts['dlg.ok'], {
            horizontalPosition: 'center',
            verticalPosition: 'bottom',
            panelClass: 'fuxa-snack-dark'
        });
        this.snackRef = snackRef;
        snackRef.afterDismissed().subscribe(() => {
            if (this.snackRef === snackRef) {
                this.snackRef = null;
                this.shown.read.clear();
                this.shown.write.clear();
            }
        });
    }

    private format(text: string, type: AccessType): string {
        const names = Array.from(this.shown[type]).map(id => this.getTagName(id));
        const max = TagUnauthorizedNotifierService.MAX_NAMES;
        let tags = names.slice(0, max).join(', ');
        if (names.length > max) {
            tags += ` (+${names.length - max})`;
        }
        return text.replace('{{tags}}', tags);
    }

    private getTagName(tagId: string): string {
        try {
            // resolved lazily: ProjectService depends on the storage services that use the interceptor
            const tag = this.injector.get(ProjectService).getTagFromId(tagId);
            return tag?.name || tag?.label || tagId;
        } catch {
            return tagId;
        }
    }
}
