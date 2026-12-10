import { describe, expect, it } from 'vitest';
import { cleanValueBlock, computeSplits, type ValueRecipient } from '../src/lib/value.ts';

const node = (n: string) => `02${n.repeat(64).slice(0, 64)}`;
const r = (name: string, split: number, fee = false, type: 'node' | 'lnaddress' = 'node', address = node('a')): ValueRecipient => ({ name, type, address, split, fee });

describe('computeSplits', () => {
  it('shares the amount in proportion to the splits', () => {
    const out = computeSplits(1000, [r('Host', 90), r('Producer', 10)]);
    expect(out.map((p) => p.sats)).toEqual([900, 100]);
  });

  it('takes fee recipients first, as a percentage', () => {
    const out = computeSplits(1000, [r('Host', 50), r('Cohost', 50), r('App', 5, true)]);
    expect(out.find((p) => p.recipient.name === 'App')!.sats).toBe(50);
    expect(out.find((p) => p.recipient.name === 'Host')!.sats).toBe(475);
  });

  it('never pays more than the total and drops shares under one sat', () => {
    const out = computeSplits(10, [r('A', 97), r('B', 2), r('C', 1)]);
    expect(out.reduce((a, p) => a + p.sats, 0)).toBeLessThanOrEqual(10);
    expect(out.map((p) => p.recipient.name)).toEqual(['A']);
  });

  it('refuses nonsense amounts', () => {
    expect(computeSplits(0, [r('A', 1)])).toEqual([]);
    expect(computeSplits(1.5, [r('A', 1)])).toEqual([]);
    expect(computeSplits(-5, [r('A', 1)])).toEqual([]);
  });

  it('ignores fees that add up to more than everything', () => {
    const out = computeSplits(100, [r('A', 1), r('Greedy', 150, true)]);
    expect(out.map((p) => [p.recipient.name, p.sats])).toEqual([['A', 100]]);
  });
});

describe('cleanValueBlock', () => {
  it('keeps valid recipients and drops invalid ones', () => {
    const block = cleanValueBlock({
      type: 'lightning', method: 'keysend', suggested: '0.00000005',
      recipients: [
        { name: 'Good', type: 'node', address: node('b'), split: '60' },
        { name: 'Bad key', type: 'node', address: 'zz', split: 10 },
        { name: 'Address', type: 'lnaddress', address: 'Host@Example.com', split: 40 },
        { name: 'Zero', type: 'node', address: node('c'), split: 0 },
        { name: 'Weird', type: 'bolt12', address: 'x', split: 5 },
      ],
    });
    expect(block?.recipients.map((x) => x.name)).toEqual(['Good', 'Address']);
    expect(block?.recipients[1]!.address).toBe('host@example.com');
  });

  it('refuses non-lightning blocks and empty ones', () => {
    expect(cleanValueBlock({ type: 'monero', recipients: [{ type: 'node', address: node('a'), split: 1 }] })).toBeNull();
    expect(cleanValueBlock({ type: 'lightning', recipients: [] })).toBeNull();
    expect(cleanValueBlock(null)).toBeNull();
  });

  it('keeps an exact routing record; a recipient whose record is incomplete, unsupported or inexact is not paid at all', () => {
    const r = (extra: Record<string, unknown>, type = 'node', address = node('a')) => ({ name: 'R', type, address, split: 1, ...extra });
    const ok = cleanValueBlock({ type: 'lightning', recipients: [r({ customKey: '696969', customValue: 'abc' }), r({})] });
    expect(ok?.recipients.map((x) => [x.customKey, x.customValue])).toEqual([['696969', 'abc'], [undefined, undefined]]);
    for (const bad of [
      { customKey: '696969' }, { customValue: 'abc' }, // incomplete
      { customKey: '696969', customValue: '' }, { customKey: '', customValue: 'abc' },
      { customKey: 'nope', customValue: 'abc' }, { customKey: '0696969', customValue: 'abc' }, { customKey: ' 696969', customValue: 'abc' }, { customKey: '696969.0', customValue: 'abc' }, // inexact key
      { customKey: '696969', customValue: ' abc' }, { customKey: '696969', customValue: 'a\nb' }, { customKey: '696969', customValue: 'x'.repeat(257) }, // inexact value
      { customKey: '1000', customValue: 'abc' }, { customKey: '7629169', customValue: 'abc' }, { customKey: '99999999999999999', customValue: 'abc' }, // unsupported type
      { customKey: 696969, customValue: 'abc' },
    ]) expect(cleanValueBlock({ type: 'lightning', recipients: [r(bad)] }), JSON.stringify(bad)).toBeNull();
    // A Lightning address can't carry one.
    expect(cleanValueBlock({ type: 'lightning', recipients: [r({ customKey: '696969', customValue: 'abc' }, 'lnaddress', 'a@b.example')] })).toBeNull();
    // The others are still paid, and the bad one is left out (its share is not sent untagged).
    const mixed = cleanValueBlock({ type: 'lightning', recipients: [r({ customKey: '696969' }), r({}, 'node', node('b'))] });
    expect(mixed?.recipients.map((x) => x.address)).toEqual([node('b')]);
  });
});
