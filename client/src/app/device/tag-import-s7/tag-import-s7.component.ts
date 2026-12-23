import { Component, Inject } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { Device, Tag, TAG_PREFIX } from '../../_models/device';
import { Utils } from '../../_helpers/utils';

export interface TagImportS7Data {
    device: Device;
    tags: Tag[];
}

interface ImportRow {
    name: string;
    fuxaType: string;
    address: string;
    offsetText: string;
    status: 'new' | 'duplicate' | 'invalid';
    message?: string;
    selected?: boolean;
}

// Non-optimized S7 DB layout (classic access): Bool is bit packed; every multi-byte
// type (Int/Word/DInt/DWord/Real) and nested Struct starts on an even byte - there is
// no 4-byte alignment in a standard DB. Byte types (Byte/Char/SByte/USInt/SInt) are
// 1 byte. FUXA has no signed 8-bit tag type, so SInt/SByte/USInt are imported as
// Byte to keep the byte width (and therefore every following offset) correct.
const TYPE_MAP: { [k: string]: { fuxa: string; kind: string; size: number } } = {
    bool: { fuxa: 'Bool', kind: 'DBX', size: 0 },
    byte: { fuxa: 'Byte', kind: 'DBB', size: 1 },
    char: { fuxa: 'Byte', kind: 'DBB', size: 1 },
    sbyte: { fuxa: 'Byte', kind: 'DBB', size: 1 },
    usint: { fuxa: 'Byte', kind: 'DBB', size: 1 },
    sint: { fuxa: 'Byte', kind: 'DBB', size: 1 },
    int: { fuxa: 'Int', kind: 'DBW', size: 2 },
    word: { fuxa: 'Word', kind: 'DBW', size: 2 },
    uint: { fuxa: 'Word', kind: 'DBW', size: 2 },
    dint: { fuxa: 'DInt', kind: 'DBD', size: 4 },
    udint: { fuxa: 'DWord', kind: 'DBD', size: 4 },
    dword: { fuxa: 'DWord', kind: 'DBD', size: 4 },
    real: { fuxa: 'Real', kind: 'DBD', size: 4 }
    // LReal intentionally omitted: FUXA has no 64-bit tag type and mapping it to Real
    // would reserve 8 bytes while the tag only reads 4, shifting every later offset.
};

@Component({
    selector: 'app-tag-import-s7',
    templateUrl: './tag-import-s7.component.html',
    styleUrls: ['./tag-import-s7.component.scss']
})
export class TagImportS7Component {

    dbNumber: number = null;
    baseOffset = 0;
    prefixFilter = '';
    fileName = '';
    loadedText = '';
    loadedFileName = '';
    parseError = '';
    rows: ImportRow[] = [];
    format: 'scl' | 'csv' | 'unknown' = 'unknown';

    existingNames: Set<string>;
    existingAddresses: Set<string>;

    constructor(
        public dialogRef: MatDialogRef<TagImportS7Component>,
        @Inject(MAT_DIALOG_DATA) public data: TagImportS7Data,
        private translate: TranslateService
    ) {
        const tags = (data && data.tags) ? data.tags : [];
        this.existingNames = new Set(tags.map((t) => String(t.name || '').trim().toLowerCase()));
        this.existingAddresses = new Set(tags.map((t) => this.normAddr(t.address)));
    }

    get isValidDb(): boolean {
        const n = Number(this.dbNumber);
        return Number.isInteger(n) && n >= 1 && n <= 65535;
    }

    onDbNumberChange() {
        // The DB number can be filled (or changed) after the file is chosen: re-parse the
        // loaded file so the preview always matches the number in the field.
        if (this.loadedText) {
            this.parse(this.loadedText, this.loadedFileName);
        }
    }

    normAddr(addr: string): string {
        return String(addr || '').replace(/\s/g, '').replace(/^%/, '').toUpperCase();
    }

    onFile(ev: any) {
        const file: File = ev.target && ev.target.files ? ev.target.files[0] : null;
        if (!file) { return; }
        this.fileName = file.name;
        this.loadedFileName = file.name;
        const reader = new FileReader();
        reader.onload = () => {
            const text = String(reader.result || '');
            this.loadedText = text;
            try {
                this.parse(text, file.name);
            } catch (e) {
                this.rows = [];
                this.parseError = (e && e.message) ? e.message : this.translate.instant('device.import-err-file');
            }
        };
        reader.readAsText(file);
        ev.target.value = '';
    }

    parse(text: string, fileName: string) {
        this.parseError = '';
        this.rows = [];
        if (!this.isValidDb) {
            // The TIA external source (.db) does not carry the DB number: without it the
            // generated DBx addresses would be invalid (DBnull.*), so refuse to parse.
            this.format = 'unknown';
            this.parseError = this.translate.instant('device.import-err-db');
            return;
        }
        const clean = text.replace(/\r/g, '');
        if (/DATA_BLOCK/i.test(clean) && /STRUCT/i.test(clean)) {
            this.format = 'scl';
            if (/S7_Optimized_Access\s*:=\s*'TRUE'/i.test(clean)) {
                // Optimized access blocks have no fixed layout: absolute DBx addresses
                // cannot be read through PUT/GET, so refuse instead of inventing offsets.
                this.parseError = this.translate.instant('device.import-err-optimized');
                return;
            }
            this.parseScl(clean);
        } else {
            this.format = 'csv';
            this.parseCsv(clean);
        }
        if (!this.rows.length && !this.parseError) {
            this.parseError = this.translate.instant('device.import-err-empty');
        }
    }

    // ---- SCL (external TIA source: DATA_BLOCK ... STRUCT ... END_STRUCT) ----
    private parseScl(text: string) {
        const lines = text.split('\n');
        let inStruct = false;
        let byteOffset = this.baseOffset;
        let bitPos = 0;
        const structStack: string[] = [];
        const closeBits = () => { if (bitPos > 0) { byteOffset++; bitPos = 0; } };
        // Standard (non-optimized) DB: multi-byte types and nested Structs align to an even byte.
        const alignEven = () => { if (byteOffset % 2 !== 0) { byteOffset++; } };
        const memberRe = /^(?:(?:hidden|visible|readonly)\s+)?(?:"([^"]+)"|([A-Za-z_][\w\-]*))\s*:\s*([A-Za-z][A-Za-z0-9_]*)(\s*\[[^\]]*\])?/;

        for (const raw of lines) {
            // TIA writes non-default attributes as `hidden { ExternalAccessible := 'False'; ... } : Int;`
            const line = raw.trim().replace(/\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim();
            if (!line) { continue; }
            if (/^STRUCT\b/i.test(line)) { inStruct = true; continue; }
            if (/^END_STRUCT\b/i.test(line)) {
                if (structStack.length) {
                    // A struct always occupies an even number of bytes, so whatever
                    // follows it starts on a word boundary.
                    closeBits();
                    alignEven();
                    structStack.pop();
                    continue;
                }
                break; // root END_STRUCT
            }
            if (!inStruct) { continue; }

            const m = memberRe.exec(line);
            if (!m) { continue; }
            const name = (m[1] || m[2] || '').trim();
            const rawType = (m[3] || '').trim();
            const s7type = rawType.toLowerCase();
            if (m[4]) { // arrays are out of scope in v1
                this.rows.push({ name: this.qualifiedName(structStack, name), fuxaType: '', address: '', offsetText: '', status: 'invalid', selected: false, message: this.translate.instant('device.import-err-array') });
                continue;
            }
            if (s7type === 'struct') {
                // a nested struct starts on a new even byte and reserves no bytes of its own
                closeBits();
                alignEven();
                structStack.push(name);
                continue;
            }
            const def = TYPE_MAP[s7type];
            if (!def) {
                this.rows.push({ name: this.qualifiedName(structStack, name), fuxaType: '', address: '', offsetText: '', status: 'invalid', selected: false, message: this.translate.instant('device.import-err-type', { type: rawType }) });
                continue;
            }
            const tagName = this.qualifiedName(structStack, name);
            let address = '';
            let offsetText = '';
            if (s7type === 'bool') {
                address = `DB${this.dbNumber}.DBX${byteOffset}.${bitPos}`;
                offsetText = `${byteOffset}.${bitPos}`;
                bitPos++;
                if (bitPos > 7) { byteOffset++; bitPos = 0; }
            } else {
                closeBits();
                // Only multi-byte types align to an even byte; Byte/Char/SInt/SByte/USInt
                // are 1-byte members and can sit on any offset (e.g. right after a Bool).
                if (def.size > 1) {
                    alignEven();
                }
                address = `DB${this.dbNumber}.${def.kind}${byteOffset}`;
                offsetText = String(byteOffset);
                byteOffset += def.size;
            }
            this.pushRow(tagName, def.fuxa, address, offsetText);
        }
    }

    private qualifiedName(stack: string[], name: string): string {
        return stack.length ? stack.join('.') + '.' + name : name;
    }

    // ---- CSV (tabela de tags do PLC e/ou exportação de DB) ----
    private parseCsv(text: string) {
        const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
        if (!lines.length) { return; }
        const delim = (lines[0].match(/;/g) || []).length >= (lines[0].match(/,/g) || []).length ? ';' : ',';
        const split = (l: string) => l.split(delim).map((c) => c.trim().replace(/^"|"$/g, ''));

        const header = split(lines[0]).map((h) => h.toLowerCase());
        const idxName = header.findIndex((h) => h.includes('name') || h.includes('nome'));
        const idxType = header.findIndex((h) => h.includes('data type') || h.includes('tipo') || h === 'type');
        const idxAddr = header.findIndex((h) => h.includes('address') || h.includes('endere'));
        const idxOffset = header.findIndex((h) => h.includes('offset'));
        const hasHeader = idxName >= 0 && (idxType >= 0 || idxAddr >= 0);

        let byteOffset = this.baseOffset;
        const start = hasHeader ? 1 : 0;
        for (let i = start; i < lines.length; i++) {
            const cols = split(lines[i]);
            const name = (hasHeader ? cols[idxName] : cols[0]) || '';
            if (!name) { continue; }
            const s7type = (hasHeader && idxType >= 0 ? cols[idxType] : cols[1]) || '';
            const def = TYPE_MAP[String(s7type).toLowerCase()];
            let address = '';
            let offsetText = '';
            if (hasHeader && idxAddr >= 0 && cols[idxAddr]) {
                address = this.normAddr(cols[idxAddr]);
            } else {
                let off = hasHeader && idxOffset >= 0 ? cols[idxOffset] : cols[2];
                off = String(off || '').replace(/[^\d.]/g, '');
                const parts = off.split('.');
                const bytePart = parseInt(parts[0], 10);
                if (!isNaN(bytePart)) {
                    if (def && def.kind === 'DBX') {
                        address = `DB${this.dbNumber}.DBX${bytePart}.${parts[1] || '0'}`;
                    } else if (def) {
                        address = `DB${this.dbNumber}.${def.kind}${bytePart}`;
                    }
                    offsetText = off;
                }
            }
            this.pushRow(name, def ? def.fuxa : '', address, offsetText);
        }
    }

    private pushRow(name: string, fuxaType: string, address: string, offsetText: string) {
        const cleanName = String(name).replace(/^"|"$/g, '').trim();
        if (!fuxaType || !address) {
            this.rows.push({ name: cleanName, fuxaType: fuxaType || '', address, offsetText, status: 'invalid', selected: false, message: this.translate.instant('device.import-err-unknown') });
            return;
        }
        if (cleanName.includes('@')) {
            this.rows.push({ name: cleanName, fuxaType, address, offsetText, status: 'invalid', selected: false, message: this.translate.instant('device.import-err-at') });
            return;
        }
        const isDup = this.existingAddresses.has(this.normAddr(address)) || this.existingNames.has(cleanName.toLowerCase());
        this.rows.push({ name: cleanName, fuxaType, address, offsetText, status: isDup ? 'duplicate' : 'new', selected: !isDup });
    }

    get newCount(): number {
        return this.rows.filter((r) => r.status === 'new').length;
    }

    get selectedCount(): number {
        return this.selectedRows().length;
    }

    get allVisibleSelected(): boolean {
        const visible = this.visibleRows().filter((r) => r.status === 'new');
        return visible.length > 0 && visible.every((r) => r.selected !== false);
    }

    visibleRows(): ImportRow[] {
        const p = this.prefixFilter.trim().toLowerCase();
        return p ? this.rows.filter((r) => r.name.toLowerCase().startsWith(p)) : this.rows;
    }

    selectedRows(): ImportRow[] {
        const p = this.prefixFilter.trim().toLowerCase();
        return this.rows.filter((r) => r.status === 'new' && r.selected !== false && (!p || r.name.toLowerCase().startsWith(p)));
    }

    toggleVisible(checked: boolean) {
        for (const r of this.visibleRows()) {
            if (r.status === 'new') {
                r.selected = checked;
            }
        }
    }

    add() {
        if (!this.isValidDb) {
            return;
        }
        const selected = this.selectedRows();
        const tags: Tag[] = selected.map((r) => {
            const tag = new Tag(Utils.getGUID(TAG_PREFIX));
            tag.name = r.name;
            tag.type = r.fuxaType;
            tag.address = r.address;
            tag.description = '';
            return tag;
        });
        this.dialogRef.close(tags);
    }

    cancel() {
        this.dialogRef.close(null);
    }
}
