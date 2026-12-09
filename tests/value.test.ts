import { describe, expect, it } from 'vitest';
import { cleanValueBlock, computeSplits, suggestedSatsPerMinute, type ValueRecipient } from '../src/lib/value.ts';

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
    expect(suggestedSatsPerMinute(block!)).toBe(5);
  });

  it('refuses non-lightning blocks and empty ones', () => {
    expect(cleanValueBlock({ type: 'monero', recipients: [{ type: 'node', address: node('a'), split: 1 }] })).toBeNull();
    expect(cleanValueBlock({ type: 'lightning', recipients: [] })).toBeNull();
    expect(cleanValueBlock(null)).toBeNull();
  });

  it('keeps customKey/customValue only when well formed', () => {
    const block = cleanValueBlock({ type: 'lightning', recipients: [
      { name: 'A', type: 'node', address: node('a'), split: 1, customKey: '696969', customValue: 'abc' },
      { name: 'B', type: 'node', address: node('b'), split: 1, customKey: 'nope', customValue: 'abc' },
    ] });
    expect(block?.recipients[0]!.customKey).toBe('696969');
    expect(block?.recipients[1]!.customKey).toBeUndefined();
  });
});
