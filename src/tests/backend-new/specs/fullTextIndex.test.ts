'use strict';

/**
 * Unit tests for the in-memory full-text index (tokenization, posting-list
 * maintenance, candidate intersection).
 */
import {describe, it, expect} from 'vitest';
import FullTextIndex, {tokenize} from '../../../node/search/FullTextIndex';

describe('tokenize', () => {
  it('splits Latin text into lowercase word tokens', () => {
    expect([...tokenize('Hello, WORLD! foo42')].sort())
        .toEqual(['foo42', 'hello', 'world']);
  });

  it('indexes CJK characters as unigrams', () => {
    const terms = tokenize('曾经写过的话');
    expect(terms.size).toBe(6);
    for (const ch of '曾经写过的话') expect(terms.has(ch)).toBe(true);
  });

  it('splits mixed Latin/CJK runs', () => {
    const terms = tokenize('abc中文def');
    expect(terms.has('abc')).toBe(true);
    expect(terms.has('中')).toBe(true);
    expect(terms.has('文')).toBe(true);
    expect(terms.has('def')).toBe(true);
    expect(terms.has('abc中文def')).toBe(false);
  });

  it('returns an empty set for text without word characters', () => {
    expect(tokenize(' \t\n.,!?-').size).toBe(0);
  });
});

describe('FullTextIndex', () => {
  it('finds documents by a single term', () => {
    const idx = new FullTextIndex();
    idx.addDocument('pad1', 'the quick brown fox');
    idx.addDocument('pad2', 'the lazy dog');
    expect(idx.candidates(['quick']).sort()).toEqual(['pad1']);
    expect(idx.candidates(['the']).sort()).toEqual(['pad1', 'pad2']);
  });

  it('intersects postings for multi-term queries', () => {
    const idx = new FullTextIndex();
    idx.addDocument('pad1', 'alpha beta gamma');
    idx.addDocument('pad2', 'alpha beta');
    idx.addDocument('pad3', 'alpha');
    expect(idx.candidates(['alpha', 'beta'])).toEqual(expect.arrayContaining(['pad1', 'pad2']));
    expect(idx.candidates(['alpha', 'beta'])).toHaveLength(2);
    expect(idx.candidates(['alpha', 'gamma'])).toEqual(['pad1']);
    expect(idx.candidates(['beta', 'gamma', 'delta'])).toEqual([]);
  });

  it('re-indexing a document replaces its old terms', () => {
    const idx = new FullTextIndex();
    idx.addDocument('pad1', 'first version');
    idx.addDocument('pad1', 'second version');
    expect(idx.candidates(['first'])).toEqual([]);
    expect(idx.candidates(['second'])).toEqual(['pad1']);
    expect(idx.documentCount).toBe(1);
  });

  it('removed documents no longer match', () => {
    const idx = new FullTextIndex();
    idx.addDocument('pad1', 'shared words here');
    idx.addDocument('pad2', 'shared words too');
    idx.removeDocument('pad1');
    expect(idx.candidates(['shared'])).toEqual(['pad2']);
    idx.removeDocument('pad2');
    expect(idx.candidates(['shared'])).toEqual([]);
    expect(idx.termCount).toBe(0);
    expect(idx.documentCount).toBe(0);
    // Removing again is a no-op, not an error.
    idx.removeDocument('pad2');
  });

  it('matches CJK queries through unigram intersection', () => {
    const idx = new FullTextIndex();
    idx.addDocument('pad1', '我曾经写过的一句话在这里');
    idx.addDocument('pad2', '完全没有关系的内容');
    const candidates = idx.candidates([...tokenize('写过的话')]);
    expect(candidates).toEqual(['pad1']);
  });

  it('handles many documents without cross-contamination', () => {
    const idx = new FullTextIndex();
    for (let i = 0; i < 1000; i++) idx.addDocument(`pad${i}`, `common token unique${i}`);
    expect(idx.candidates(['common', 'unique517'])).toEqual(['pad517']);
    for (let i = 0; i < 1000; i += 2) idx.removeDocument(`pad${i}`);
    expect(idx.documentCount).toBe(500);
    expect(idx.candidates(['unique517'])).toEqual(['pad517']);
    expect(idx.candidates(['unique518'])).toEqual([]);
    expect(idx.candidates(['common'])).toHaveLength(500);
  });
});
