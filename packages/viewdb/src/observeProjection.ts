import { isEqual } from 'lodash';
import type { ObserveOptions, QueryObject, VDocument } from './types';

// Only the freshly merged observer query is changed, not the cursor's projection.
export function retainProjectedId(query: QueryObject): boolean {
  if (query.project?._id !== 0) return false;
  const { _id, ...project } = query.project;
  query.project = project;
  return true;
}

export function sameProjectedId(a: VDocument, b: VDocument): boolean {
  return isEqual(a._id, b._id);
}

function withoutId({ _id, ...row }: VDocument): VDocument {
  return row;
}

export function hideIdsInEvents(options: ObserveOptions): ObserveOptions {
  const { init, added, removed, changed, moved } = options;
  return {
    ...options,
    init: init && ((rows) => init.call(options, rows.map(withoutId))),
    added: added && ((row, index) => added.call(options, withoutId(row), index)),
    removed: removed && ((row, index) => removed.call(options, withoutId(row), index)),
    changed: changed && ((before, after, index) => changed.call(options, withoutId(before), withoutId(after), index)),
    moved: moved && ((row, from, to) => moved.call(options, withoutId(row), from, to))
  };
}
