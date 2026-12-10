// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { decodeText } from '../server/charset.ts';

const latin1 = (s: string) => Buffer.from(s, 'latin1');
const TITLE = 'Café à la crème';

describe('reading feeds that are not UTF-8', () => {
  it('by the charset in the header, else in the XML', () => {
    expect(decodeText(latin1(TITLE), 'text/xml; charset=ISO-8859-1')).toBe(TITLE);
    expect(decodeText(latin1(TITLE), 'text/xml; Charset="windows-1252"')).toBe(TITLE);
    const xml = `<?xml version="1.0" encoding='iso-8859-1'?><title>${TITLE}</title>`;
    expect(decodeText(latin1(xml), 'application/rss+xml')).toBe(xml);
    expect(decodeText(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), 'text/xml; charset=windows-1251')).toBe('Привет');
    expect(decodeText(Buffer.from([0x93, 0xfa, 0x96, 0x7b]), 'text/xml; charset=Shift_JIS')).toBe('日本');
    expect(decodeText(Buffer.from('\x1b$BF|K\\\x1b(B', 'latin1'), 'text/xml; charset=iso-2022-jp')).toBe('日本');
  });

  it('UTF-8 stays UTF-8, even when the server claims otherwise', () => {
    expect(decodeText(Buffer.from(TITLE), 'text/xml; charset=ISO-8859-1')).toBe(TITLE);
    expect(decodeText(Buffer.from(TITLE))).toBe(TITLE);
    expect(decodeText(Buffer.from(`﻿${TITLE}`), 'text/xml')).toBe(TITLE);
  });

  it('a byte order mark decides', () => {
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(TITLE, 'utf16le')]), 'text/xml; charset=utf-8')).toBe(TITLE);
    expect(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(TITLE, 'utf16le').swap16()]))).toBe(TITLE);
  });

  it('with no usable clue, or an unknown one, marks what it cannot read', () => {
    expect(decodeText(latin1('Café'), 'text/xml; charset=nonsense')).toBe('Caf�');
    expect(decodeText(new Uint8Array())).toBe('');
  });
});
