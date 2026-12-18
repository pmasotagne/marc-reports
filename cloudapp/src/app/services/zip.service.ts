import { Injectable } from '@angular/core';
import type { GeneratedFile } from '../models/types';

@Injectable({ providedIn: 'root' })
export class ZipService {

  private _crcTable: Uint32Array | null = null;

  private getCrcTable(): Uint32Array {
    if (this._crcTable) return this._crcTable;
    this._crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
      this._crcTable[i] = c;
    }
    return this._crcTable;
  }

  private crc32(data: Uint8Array): number {
    const table = this.getCrcTable();
    let crc = 0xffffffff;
    for (let k = 0; k < data.length; k++) {
      crc = table[(crc ^ data[k]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  private setU32(dv: DataView, offset: number, value: number): void {
    dv.setUint32(offset, value >>> 0, true);
  }

  private setU16(dv: DataView, offset: number, value: number): void {
    dv.setUint16(offset, value & 0xffff, true);
  }

  buildZip(files: GeneratedFile[]): Blob {
    const enc = new TextEncoder();
    const parts: BlobPart[] = [];
    const centralEntries: Uint8Array[] = [];
    const offsets: number[] = [];
    let localOffset = 0;

    files.forEach(f => {
      const nameBytes = enc.encode(f.name);     // UTF-8
      const data = enc.encode(f.content);        // UTF-8
      const crc = this.crc32(data);

      // ── Local file header (30 bytes + name) ──
      const lhBuf = new ArrayBuffer(30 + nameBytes.length);
      const lh = new DataView(lhBuf);
      this.setU32(lh, 0, 0x04034b50);   // signature
      this.setU16(lh, 4, 20);            // version needed: 2.0
      this.setU16(lh, 6, 0x0800);        // flags: bit 11 = UTF-8 filename
      this.setU16(lh, 8, 0);             // compression: stored
      this.setU16(lh, 10, 0);            // mod time
      this.setU16(lh, 12, 0);            // mod date
      this.setU32(lh, 14, crc);          // crc-32
      this.setU32(lh, 18, data.length);  // compressed size
      this.setU32(lh, 22, data.length);  // uncompressed size
      this.setU16(lh, 26, nameBytes.length); // filename length
      this.setU16(lh, 28, 0);            // extra field length
      new Uint8Array(lhBuf).set(nameBytes, 30);

      const localHeader = new Uint8Array(lhBuf);
      offsets.push(localOffset);
      localOffset += localHeader.length + data.length;
      parts.push(localHeader, data);

      // ── Central directory entry (46 bytes + name) ──
      const cdBuf = new ArrayBuffer(46 + nameBytes.length);
      const cd = new DataView(cdBuf);
      this.setU32(cd, 0, 0x02014b50);   // signature
      this.setU16(cd, 4, 20);            // version made by: 2.0
      this.setU16(cd, 6, 20);            // version needed: 2.0
      this.setU16(cd, 8, 0x0800);        // flags: UTF-8
      this.setU16(cd, 10, 0);            // compression: stored
      this.setU16(cd, 12, 0);            // mod time
      this.setU16(cd, 14, 0);            // mod date
      this.setU32(cd, 16, crc);          // crc-32
      this.setU32(cd, 20, data.length);  // compressed size
      this.setU32(cd, 24, data.length);  // uncompressed size
      this.setU16(cd, 28, nameBytes.length); // filename length
      this.setU16(cd, 30, 0);            // extra field length
      this.setU16(cd, 32, 0);            // comment length
      this.setU16(cd, 34, 0);            // disk number start
      this.setU16(cd, 36, 0);            // internal attributes
      this.setU32(cd, 38, 0);            // external attributes
      this.setU32(cd, 42, offsets[offsets.length - 1]); // relative offset
      new Uint8Array(cdBuf).set(nameBytes, 46);
      centralEntries.push(new Uint8Array(cdBuf));
    });

    const cdOffset = localOffset;
    const cdSize = centralEntries.reduce((s, c) => s + c.length, 0);

    // ── End of central directory (22 bytes) ──
    const eocdBuf = new ArrayBuffer(22);
    const eocd = new DataView(eocdBuf);
    this.setU32(eocd, 0, 0x06054b50);   // signature
    this.setU16(eocd, 4, 0);             // disk number
    this.setU16(eocd, 6, 0);             // disk with central dir
    this.setU16(eocd, 8, files.length);  // entries on this disk
    this.setU16(eocd, 10, files.length); // total entries
    this.setU32(eocd, 12, cdSize);       // central dir size
    this.setU32(eocd, 16, cdOffset);     // central dir offset
    this.setU16(eocd, 20, 0);            // comment length

    parts.push(...centralEntries, new Uint8Array(eocdBuf));
    return new Blob(parts, { type: 'application/zip' });
  }

  private downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  downloadFiles(files: GeneratedFile[], setId: string): void {
    if (files.length === 0) return;
    if (files.length === 1) {
      this.downloadBlob(
        new Blob([files[0].content], { type: 'text/plain;charset=utf-8' }),
        files[0].name
      );
      return;
    }
    this.downloadBlob(this.buildZip(files), `informes_${setId}_${this.fileTimestamp()}.zip`);
  }

  private fileTimestamp(date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return [
      date.getFullYear(),
      pad(date.getMonth() + 1),
      pad(date.getDate()),
    ].join('-') + '_' + [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join('');
  }
}
