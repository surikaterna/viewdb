import _ = require('lodash');
import Kuery = require('kuery');
import merge = require('./merger');
import { hideIdsInEvents, retainProjectedId, sameProjectedId } from './observeProjection';
import { QueryObject, VDocument, ObserveOptions, CollectionLike, MergeOptions } from './types';

const hasId = (doc: VDocument) => doc._id != null;
const hasStringId = (doc: VDocument) => typeof doc._id === 'string';
const keyById = (doc: VDocument) => String(doc._id);

class Observer {
  _query: QueryObject;
  _queryOptions: QueryObject;
  _options: ObserveOptions;
  _collection: CollectionLike;
  _cache: VDocument[] | null;
  _refreshPending: boolean;
  private readsStarted = 0;
  private readsApplied = 0;
  private pendingResults?: Map<number, { rows: VDocument[] | undefined; hideId: boolean }>;
  private initialized = false;

  constructor(
    query: QueryObject,
    queryOptions: QueryObject,
    collection: CollectionLike,
    options: ObserveOptions,
    private readonly useProjectedId = false
  ) {
    this._query = query;
    this._queryOptions = queryOptions;
    this._options = options;
    this._collection = collection;
    this._cache = [];
    this._refreshPending = false;

    const self = this;
    const enableBatching = options.enableBatching === true;

    const listener = function (changedDocs?: VDocument[]) {
      if (self.readsStarted === self.readsApplied && self.isIrrelevant(changedDocs)) {
        return;
      }

      if (enableBatching) {
        if (!self._refreshPending) {
          self._refreshPending = true;
          queueMicrotask(() => {
            self._refreshPending = false;
            if (self._cache !== null) {
              self.refresh();
            }
          });
        }
      } else {
        self.refresh();
      }
    };
    collection.on('change', listener);
    this.refresh();

    return {
      stop: function () {
        self._cache = null;
        self.pendingResults = undefined;
        collection.removeListener('change', listener);
      }
    } as any;
  }

  /**
   * Returns true if we can prove the change is irrelevant to this observer.
   * Conservative: returns false (not irrelevant) when in doubt.
   */
  isIrrelevant(changedDocs?: any): boolean {
    if (!changedDocs || !Array.isArray(changedDocs) || changedDocs.length === 0) {
      return false;
    }
    if (!this._cache || !this._query.query) {
      return false;
    }

    const q = new Kuery(this._query.query);
    if (q.find(changedDocs).length > 0) {
      return false;
    }

    const changedIds = new Set<string>();
    for (const d of changedDocs) {
      const id = d._id;
      if (id) changedIds.add(id);
    }

    if (changedIds.size > 0 && this._cache.some((d) => d._id != null && changedIds.has(d._id))) {
      return false;
    }

    return true;
  }

  refresh(): void {
    if (this._cache === null) return;
    const read = this.readsStarted++;
    const query = { ...this._query, ...this._queryOptions };
    const hideId = this.useProjectedId && retainProjectedId(query);
    this._collection._getDocuments(query, (_err, result) => {
      if (this._cache === null) return;
      // Preserve captured intermediate states without applying a delta before its baseline.
      if (read !== this.readsApplied) {
        this.pendingResults ??= new Map();
        this.pendingResults.set(read, { rows: result, hideId });
        return;
      }
      this.applyResult(result, hideId);
      while (this._cache !== null && this.pendingResults?.has(this.readsApplied)) {
        const next = this.pendingResults.get(this.readsApplied)!;
        this.pendingResults.delete(this.readsApplied);
        this.applyResult(next.rows, next.hideId);
      }
    });
  }

  private applyResult(result: VDocument[] | undefined, hideId: boolean): void {
    if (result) {
      const options = hideId ? hideIdsInEvents(this._options) : this._options;
      if (!this.initialized && options.init) {
        this._cache = result;
        options.init(result);
      } else {
        const cache = this._cache!;
        // A MongoDB ObjectId and its hex string are distinct IDs.
        const canKey = hideId ? hasStringId : hasId;
        const keyFn = result.every(canKey) && cache.every(canKey) ? keyById : undefined;
        const mergeOptions: MergeOptions<VDocument> = { ...options, keyFn };
        if (hideId && !keyFn) mergeOptions.comparatorId = sameProjectedId;
        const merged = merge(cache, result, mergeOptions);
        if (this._cache !== null) this._cache = merged;
      }
      this.initialized = true;
    }
    this.readsApplied++;
  }
}

export = Observer;
