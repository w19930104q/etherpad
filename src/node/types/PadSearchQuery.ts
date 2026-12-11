export type PadFilter = "all" | "active" | "recent" | "empty" | "stale" | "trash";

export const PAD_FILTERS: PadFilter[] = ["all", "active", "recent", "empty", "stale", "trash"];

export type PadSearchQuery = {
  pattern: string;
  offset: number;
  limit: number;
  ascending: boolean;
  sortBy: "padName" | "lastEdited" | "userCount" | "revisionNumber" | "createdAt";
  // Filter chip. Defaults to "all". Applied server-side so pagination
  // reflects the filtered universe — without this, the chip filters only
  // the current page slice and "0 empty pads" can appear on page 1 while
  // page 2 has nothing but empties.
  filter?: PadFilter;
  createdAfter?: number;
  createdBefore?: number;
  editedAfter?: number;
  editedBefore?: number;
  authorId?: string;
  includeTrashed?: boolean;
}


export type PadQueryResult = {
  padName: string,
  createdAt: number,
  lastEdited: number,
  authorId: string,
  authorIds?: string[],
  userCount: number,
  revisionNumber: number,
  trashedAt?: number,
}
