export type PadFilter = 'all' | 'active' | 'recent' | 'empty' | 'stale' | 'trash';

export type PadSearchQuery = {
  pattern: string;
  offset: number;
  limit: number;
  ascending: boolean;
  sortBy: string;
  filter?: PadFilter;
  createdAfter?: string;
  createdBefore?: string;
  editedAfter?: string;
  editedBefore?: string;
  authorId?: string;
  includeTrashed?: boolean;
}


export type PadSearchResult = {
  total: number;
  results?: PadType[]
}

export type PadType = {
  padName: string;
  createdAt: number;
  lastEdited: number;
  authorId: string;
  userCount: number;
  revisionNumber: number;
  trashedAt?: number;
}
