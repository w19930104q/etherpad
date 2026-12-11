'use strict';

/**
 * In-memory full-text search index over pad contents.
 *
 * Design notes:
 *
 * - The index stores postings only (term -> document ids), never document
 *   text, so its memory footprint stays small and proportional to the number
 *   of distinct terms. Snippets and exact phrase verification happen at query
 *   time against the pad records read from the database.
 *
 * - Tokenization: runs of Latin letters/digits become lowercase word tokens;
 *   CJK characters (Han, Hiragana, Katakana, Hangul) are indexed as unigrams
 *   because they have no word boundaries. A query is tokenized the same way
 *   and the posting lists are intersected (AND semantics), which yields a
 *   candidate superset; exact phrase matching is then verified by substring
 *   search on the candidate texts.
 *
 * - Postings are unsorted arrays of numeric document ids. Removal uses
 *   swap-with-last + pop (O(1)) instead of splice (O(n)) so that re-indexing
 *   a pad on every revision commit stays cheap. Intersection builds temporary
 *   Sets at query time; that cost is bounded by the posting lists of the
 *   query terms only.
 */

// Han (incl. ext A, compat), Hiragana, Katakana, Hangul syllables.
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * Splits text into index terms. Returns a Set so each term is stored once
 * per document.
 */
export const tokenize = (text: string): Set<string> => {
  const terms = new Set<string>();
  let word = '';
  const flushWord = () => {
    if (word !== '') {
      terms.add(word);
      word = '';
    }
  };
  // for...of iterates code points, which is what we want for CJK.
  for (const ch of text.toLowerCase()) {
    if (CJK_RE.test(ch)) {
      flushWord();
      terms.add(ch);
    } else if (WORD_CHAR_RE.test(ch)) {
      word += ch;
    } else {
      flushWord();
    }
  }
  flushWord();
  return terms;
};

export default class FullTextIndex {
  // term -> unordered document ids (each id appears at most once per list)
  private postings = new Map<string, number[]>();
  // document id -> its terms (needed to remove the document from postings)
  private docTerms = new Map<number, string[]>();
  private padIdToDocId = new Map<string, number>();
  private docIdToPadId = new Map<number, string>();
  private nextDocId = 0;

  get documentCount(): number {
    return this.padIdToDocId.size;
  }

  get termCount(): number {
    return this.postings.size;
  }

  has(padId: string): boolean {
    return this.padIdToDocId.has(padId);
  }

  addDocument(padId: string, text: string): void {
    this.removeDocument(padId);
    const docId = this.nextDocId++;
    const terms = [...tokenize(text)];
    this.padIdToDocId.set(padId, docId);
    this.docIdToPadId.set(docId, padId);
    this.docTerms.set(docId, terms);
    for (const term of terms) {
      let list = this.postings.get(term);
      if (list === undefined) {
        list = [];
        this.postings.set(term, list);
      }
      list.push(docId);
    }
  }

  removeDocument(padId: string): void {
    const docId = this.padIdToDocId.get(padId);
    if (docId === undefined) return;
    const terms = this.docTerms.get(docId) ?? [];
    for (const term of terms) {
      const list = this.postings.get(term);
      if (list === undefined) continue;
      const i = list.indexOf(docId);
      if (i >= 0) {
        // Swap-remove: order of a posting list is irrelevant.
        list[i] = list[list.length - 1];
        list.pop();
      }
      if (list.length === 0) this.postings.delete(term);
    }
    this.docTerms.delete(docId);
    this.padIdToDocId.delete(padId);
    this.docIdToPadId.delete(docId);
  }

  /**
   * Returns the pad ids containing every query term (AND semantics). For
   * multi-term queries this is a superset of the exact phrase matches; the
   * caller verifies candidates against the actual document text.
   */
  candidates(queryTerms: string[]): string[] {
    if (queryTerms.length === 0) return [];
    const lists: number[][] = [];
    for (const term of queryTerms) {
      const list = this.postings.get(term);
      if (list === undefined || list.length === 0) return [];
      lists.push(list);
    }
    // Scan the shortest list and check membership in the others.
    lists.sort((a, b) => a.length - b.length);
    const others = lists.slice(1).map((list) => new Set(list));
    const result: string[] = [];
    for (const docId of lists[0]) {
      let ok = true;
      for (const set of others) {
        if (!set.has(docId)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const padId = this.docIdToPadId.get(docId);
        if (padId !== undefined) result.push(padId);
      }
    }
    return result;
  }

  clear(): void {
    this.postings.clear();
    this.docTerms.clear();
    this.padIdToDocId.clear();
    this.docIdToPadId.clear();
  }
}
