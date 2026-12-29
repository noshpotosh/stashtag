import type { Stash } from './models';

const MAX_TAG_LENGTH = 80;

/**
 * Match legacy tags against normalized stash title, message, or branch.
 *
 * @param stash Saved stash details or a legacy stash description.
 * @param tag Tag text to search for.
 * @returns Whether any supplied text contains the normalized nonempty tag.
 */
export function stashMatchesTag(stash: string | Partial<Stash>, tag: string) {
  const needle = normalizeTag(tag);
  if (!needle) {
    return false;
  }

  const values = typeof stash === 'string' ? [stash] : [stash.message, stash.title, stash.branch];
  return values.some((value) => normalizeMatchText(value).includes(needle));
}

/**
 * Normalize tag text consistently for matching and duplicate detection.
 *
 * @param value Raw tag text.
 * @returns The lowercased, trimmed tag with one pair of enclosing square brackets removed.
 */
export function normalizeTag(value: string) {
  return normalizeMatchText(value).replace(/^\[([^\]]+)\]$/, '$1');
}

/**
 * Move selected tags together while preserving their relative order.
 *
 * @param tags Tags in their current order.
 * @param draggedTags Tags to move as a group.
 * @param [targetTag] Insert before this tag, or append when it is omitted or absent.
 * @returns The resulting order, reusing the input array when the move is skipped.
 */
export function reorderTags(tags: string[], draggedTags: readonly string[], targetTag?: string) {
  const dragged = new Set(draggedTags);
  if (!dragged.size || (targetTag && dragged.has(targetTag))) {
    return tags;
  }

  const moving = tags.filter((tag) => dragged.has(tag));
  if (!moving.length) {
    return tags;
  }

  const remaining = tags.filter((tag) => !dragged.has(tag));
  const targetIndex = targetTag ? remaining.indexOf(targetTag) : remaining.length;
  remaining.splice(targetIndex < 0 ? remaining.length : targetIndex, 0, ...moving);
  return remaining;
}

/**
 * Return a user-facing validation error without changing persisted tags.
 *
 * @param text The proposed tag name.
 * @param existing Tag names checked for a normalized duplicate.
 * @returns A validation message, or undefined when the name is allowed.
 */
export function validateTag(text: string, existing: readonly string[]): string | undefined {
  const tag = text.trim();
  if (!normalizeTag(tag)) {
    return 'Enter some text';
  }
  if (tag.length > MAX_TAG_LENGTH) {
    return `Keep tags under ${MAX_TAG_LENGTH} characters`;
  }
  if (existing.some((item) => normalizeTag(item) === normalizeTag(tag))) {
    return 'That tag already exists';
  }

  return undefined;
}

function normalizeMatchText(value: string | undefined) {
  return (value || '').normalize('NFKC').trim().toLocaleLowerCase();
}
