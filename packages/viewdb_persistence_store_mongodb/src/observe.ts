import _ = require('lodash');
import Kuery = require('kuery');
import { projectDocument } from './utils';
import { LoggerFactory } from 'slf';
import { hideIdsInEvents, retainProjectedId, sameProjectedId } from 'viewdb/dist/observeProjection';
import type { ObserveOptions, QueryObject, VDocument } from 'viewdb/dist/types';

var ViewDB = require('viewdb');
var merge = ViewDB.merge;
var LegacyObserver = ViewDB.Observer;

const log = LoggerFactory.getLogger('viewdb:mongodb:observer');

class Observer {
  _queryOptions!: QueryObject;
  _query: any;
  _options!: ObserveOptions;
  _collection: any;
  _cache: string[] | null = [];
  _cacheIndex: Map<string, number> | null = new Map();
  listener: any = undefined;
  _kuery: any;
  _batchMs: number = 0;
  _pendingChanged: Map<string, { doc: any; index: number }> | null = null;
  _emittedInWindow: Map<string, boolean> | null = null;
  _flushTimer: ReturnType<typeof setTimeout> | null = null;
  _evalCount: number = 0;
  _matchCount: number = 0;
  _rawChangedCount: number = 0;
  _emittedChangedCount: number = 0;
  _disposed: boolean = false;
  private loading = true;
  private reload = false;
  private refreshResult?: () => void;

  constructor(query: any, queryOptions: any, collection: any, options: any, oplogListener?: any) {
    var self = this;
    self._queryOptions = queryOptions;

    if (!oplogListener) {
      return new LegacyObserver(query, queryOptions, collection, options, true);
    }
    var namespace = collection._collection.s.namespace;
    this._query = query;
    this._options = options;
    this._collection = collection;
    this._cache = [];
    this._cacheIndex = new Map();
    this.listener = undefined;
    this._kuery = new Kuery(this._query.query);

    var batchMs = options.batchMs != null ? options.batchMs : 0;
    if (batchMs > 0) {
      this._batchMs = batchMs;
      this._pendingChanged = new Map();
      this._emittedInWindow = new Map();
    }

    this.listener = oplogListener.listen(namespace, this._onOperation, this);
    this.loadInitial();

    var dispose = function () {
      if (self._disposed) return Promise.resolve();
      self._disposed = true;
      self.refreshResult = undefined;
      if (self._flushTimer) {
        clearTimeout(self._flushTimer);
        self._flushTimer = null;
      }
      self._flushPendingChanged();
      self._pendingChanged = null;
      self._emittedInWindow = null;
      if (self.listener) {
        self.listener.dispose();
      }
      self._cache = null;
      self._cacheIndex = null;
      return Promise.resolve();
    };
    return {
      stop: dispose,
      dispose: dispose
    } as any;
  }

  loadInitial(): void {
    let previous: VDocument[] | null = null;
    const read = () => {
      if (this._disposed) return;
      this.loading = true;
      this.reload = false;
      const query: QueryObject = { ...this._query, ...this._queryOptions };
      // Indexed oplog deltas alone cannot maintain a sorted, bounded, or projected query result.
      if (query.sort || query.skip || query.limit || query.project) this.refreshResult = read;
      const hideId = retainProjectedId(query);
      this._collection._getDocuments(query, (_err: Error | null, result?: VDocument[]) => {
        if (this._disposed) return;
        if (result || previous === null) {
          const rows = result ?? [];
          this._cache = _.map(rows, '_id') as string[];
          this._cacheIndex!.clear();
          this._cache.forEach((id, index) => {
            this._cacheIndex!.set(id, index);
          });
          const options = hideId ? hideIdsInEvents(this._options) : this._options;
          if (previous === null && options.init) {
            options.init(rows);
          } else {
            merge(previous, rows, { ...options, comparatorId: hideId ? sameProjectedId : comparator });
          }
          previous = rows;
        }
        // An event may already be reflected in the snapshot. Refresh rather
        // than replaying overlapping operations against unknown row positions.
        if (this.reload) queueMicrotask(read);
        else this.loading = false;
      });
    };
    read();
  }

  getStats(): { evalCount: number; matchCount: number; rawChangedCount: number; emittedChangedCount: number } {
    return {
      evalCount: this._evalCount,
      matchCount: this._matchCount,
      rawChangedCount: this._rawChangedCount,
      emittedChangedCount: this._emittedChangedCount
    };
  }

  _onOperation(doc: any): void {
    if (this._disposed) return;
    this._evalCount++;
    if (this.loading) {
      this.reload = true;
      return;
    }
    if (this.refreshResult) {
      const matches = doc.op !== 'd' && this._checkKuery(doc.o);
      if (matches || this._queryOptions.skip || this._queryOptions.project || this._cacheIndex!.has(doc.o._id)) this.refreshResult();
      return;
    }
    switch (doc.op) {
      case 'i':
        this._onInsert(doc);
        break;
      case 'u':
        this._onUpdate(doc);
        break;
      case 'd':
        this._onRemove(doc);
        break;
      default:
        log.warn('Unhandled operation: %s', doc.op);
        break;
    }
  }

  _checkKuery(doc: any): boolean {
    var matched = this._kuery.test(doc);
    if (matched) this._matchCount++;
    return matched;
  }

  _onInsert(doc: any): void {
    var index = this._cacheIndex!.get(doc.o._id);
    var match = this._checkKuery(doc.o);
    if (match) {
      if (index !== undefined) {
        // already in cache - user has been notified by loadInitial method
      } else {
        var length = this._cache!.push(doc.o._id);
        this._cacheIndex!.set(doc.o._id, length - 1);
        var document = doc.o;
        var project = this._queryOptions.project;

        if (project) {
          document = projectDocument(document, project);
        }

        if (this._options.added) {
          this._options.added(document, length - 1);
        }
      }
    }
  }

  _onUpdate(doc: any): void {
    var match = this._checkKuery(doc.o);
    if (match) {
      var index = this._cacheIndex!.get(doc.o._id);
      if (index !== undefined) {
        this._cache![index] = doc.o._id;
      } else {
        var length = this._cache!.push(doc.o._id);
        index = length - 1;
        this._cacheIndex!.set(doc.o._id, index);
      }
      if (this._options.changed) {
        this._rawChangedCount++;
        if (this._batchMs > 0) {
          if (!this._emittedInWindow!.has(doc.o._id)) {
            // Leading edge: first change for this doc in this window - emit immediately
            this._emittedChangedCount++;
            this._options.changed(null as any, doc.o, index);
            this._emittedInWindow!.set(doc.o._id, true);
            this._startBatchWindowIfNeeded();
          } else {
            // Already emitted for this doc - buffer latest for trailing edge
            this._pendingChanged!.set(doc.o._id, { doc: doc.o, index: index });
          }
        } else {
          this._emittedChangedCount++;
          this._options.changed(null as any, doc.o, index);
        }
      }
    } else {
      this._onRemove(doc);
    }
  }

  _onRemove(doc: any): void {
    var index = this._cacheIndex!.get(doc.o._id);
    if (index !== undefined) {
      this._cache!.splice(index, 1);
      this._cacheIndex!.delete(doc.o._id);

      // Cancel any pending batched changed for this document
      if (this._pendingChanged) {
        this._pendingChanged.delete(doc.o._id);
      }
      if (this._emittedInWindow) {
        this._emittedInWindow.delete(doc.o._id);
      }

      // Keep id->index map in sync for all shifted entries.
      for (var i = index; i < this._cache!.length; i++) {
        this._cacheIndex!.set(this._cache![i], i);
      }

      if (this._options.removed) {
        this._options.removed(doc.o, index);
      }
    }
  }

  _startBatchWindowIfNeeded(): void {
    if (this._flushTimer !== null) return;
    var self = this;
    this._flushTimer = setTimeout(function () {
      self._flushTimer = null;
      if (self._disposed) return;
      self._flushPendingChanged();
      if (self._emittedInWindow) {
        self._emittedInWindow.clear();
      }
    }, this._batchMs);
  }

  _flushPendingChanged(): void {
    if (!this._pendingChanged || this._pendingChanged.size === 0) return;
    var self = this;
    this._pendingChanged.forEach(function (entry, docId) {
      if (self._options.changed && self._cache && self._cacheIndex) {
        var currentIndex = self._cacheIndex.get(docId);
        if (currentIndex !== undefined) {
          self._emittedChangedCount++;
          self._options.changed(null as any, entry.doc, currentIndex);
        }
      }
    });
    this._pendingChanged.clear();
  }
}

function comparator(a: VDocument, b: VDocument): boolean {
  return a._id == null || b._id == null ? _.isEqual(a, b) : _.isEqual(a._id, b._id);
}

export = Observer;
