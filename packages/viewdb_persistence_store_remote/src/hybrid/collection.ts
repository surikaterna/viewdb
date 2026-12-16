import _ = require('lodash');
import HybridCursor = require('./cursor');
import * as cacheUtils from '../cacheUtils';

class HybridCollection {
  _local: any;
  _remote: any;
  _name: string;
  _options: any;
  _cacheCollection: any;
  _projectedDocumentCollection: any;
  private cacheWrites = new Map<string, { generation: number; writing: boolean; failed?: boolean; publish?: () => void }>();

  constructor(local: any, remote: any, name: string, options: any, cacheCollection?: any, projectedDocumentCollection?: any) {
    this._local = local;
    this._remote = remote;
    this._name = name;
    this._options = options;
    this._cacheCollection = cacheCollection;
    this._projectedDocumentCollection = projectedDocumentCollection;
  }

  private cacheKey(query: any, skip: number, limit: number, sort: any, project: any): string {
    const hash = cacheUtils.generateQueryHash(query, this._name, skip, limit, sort, project);
    // Older projected metadata contains raw document IDs, not projected storage keys.
    return _.isEmpty(project) ? hash : `projected:${hash}`;
  }

  private projectedKeyPrefix(project: Record<string, 0 | 1>): string {
    return cacheUtils.generateQueryHash({}, this._name, undefined, undefined, undefined, project);
  }

  private projectedRowKey(prefix: string, id: unknown): string {
    return `${prefix}:${JSON.stringify(id)}`;
  }

  find(query: any, options?: any): HybridCursor {
    return new HybridCursor(
      query,
      this._local.find(query, options),
      this._remote.find(query, options),
      options,
      Object.assign({}, this._options, {
        onCacheUpdateCallback: this._cacheQuery.bind(this),
        getCachedData: this._getCachedData.bind(this),
        createCacheRetention: (query: any, skip: number, limit: number, sort: any, project: any) => {
          const key = this.cacheKey(query, skip, limit, sort, project);
          const prefix = _.isEmpty(project) ? undefined : this.projectedKeyPrefix(project);
          const collection = prefix ? this._projectedDocumentCollection : this._local;
          const observer = {};
          return (rows?: any[]) => {
            if (rows) {
              const ids = rows.map((row) => (prefix ? this.projectedRowKey(prefix, row._id) : row._id));
              this._options.activeCache.set(observer, { key, collection, ids });
            } else {
              this._options.activeCache.delete(observer);
            }
          };
        }
      })
    );
  }

  save(doc: any, callback?: any): any {
    if (this._options.syncWrites) {
      this._remote.save(doc, callback);
    }
    return this._local.save(doc, callback);
  }

  insert(doc: any, callback?: any): any {
    var self = this;
    return this._local.insert(doc, function (err: Error | null, result: any) {
      if (self._options.syncWrites) {
        self._remote.insert(doc, callback);
      }
      if (callback) {
        callback(err, result);
      }
    });
  }

  remove(query: any, options?: any, callback?: any): any {
    var self = this;
    return this._local.remove(query, options, function (err: Error | null, result: any) {
      if (self._options.syncWrites) {
        self._remote.remove(query, options);
      }
      if (callback) {
        callback(err, result);
      }
    });
  }

  _cacheQuery(
    query: any,
    skip: number,
    limit: number,
    sort: Record<string, 1 | -1> | undefined,
    project: Record<string, 0 | 1> | undefined,
    documents: any[]
  ): void {
    if (!this._options.cacheQueries) {
      return;
    }

    const queryHash = this.cacheKey(query, skip, limit, sort, project);
    const prefix = project && !_.isEmpty(project) ? this.projectedKeyPrefix(project) : undefined;
    const collection = prefix ? this._projectedDocumentCollection : this._local;
    // Without an ID there is no stable identity to use for a projected row.
    if (prefix && documents.some((document) => document._id == null)) return;
    const now = Date.now();
    // Observer deltas mutate the source array in place; each publication must own its snapshot.
    const rows = prefix
      ? documents.map((document) => ({ _id: this.projectedRowKey(prefix, document._id), _insertedAt: now, version: document.version, document }))
      : documents.map((document) => ({ ...document, _insertedAt: now }));
    const resultSet = rows.map((row) => row._id);
    const state = this.cacheWrites.get(queryHash) ?? { generation: 0, writing: false };
    this.cacheWrites.set(queryHash, state);
    const generation = ++state.generation;
    state.publish = undefined;
    state.failed = false;
    const ready = (err: Error | null) => {
      if (state.generation !== generation) return;
      if (err) {
        state.failed = true;
        if (!state.writing) this.cacheWrites.delete(queryHash);
        return;
      }
      const publish = () => {
        state.writing = true;
        this._cacheCollection.save({ _id: queryHash, createDateTime: now, resultSet }, { skipVersioning: true, skipTimestamp: true }, () => {
          state.writing = false;
          const pending = state.publish;
          state.publish = undefined;
          if (pending) pending();
          else if (state.generation === generation || state.failed) this.cacheWrites.delete(queryHash);
        });
      };
      if (state.writing) state.publish = publish;
      else publish();
    };
    // Submit row writes now, before the application can queue a later local edit.
    if (rows.length) collection.save(rows, { skipVersioning: true, skipTimestamp: true, versionCheck: true, acceptSameVersion: true }, ready);
    else ready(null);
  }

  _getCachedData(
    query: any,
    skip: number,
    limit: number,
    sort: Record<string, 1 | -1> | undefined,
    project: Record<string, 0 | 1> | undefined,
    callback: any
  ): void {
    var self = this;
    this._getCachedIds(query, skip, limit, sort, project, function (ids: any) {
      if (!ids) {
        callback(undefined);
        return;
      }

      var collection = self._local;
      var isProjected = !_.isEmpty(project);
      if (isProjected) {
        collection = self._projectedDocumentCollection;
      }

      collection.find({ _id: { $in: ids } }).toArray(function (cacheError: Error | null, cachedResults: any) {
        if (cacheError) return callback(cacheError);
        if (ids.length !== cachedResults.length) return callback(null);
        if (!isProjected) return callback(null, cachedResults);

        const byId = new Map<string, any>(cachedResults.map((row: any) => [row._id, row]));
        callback(
          null,
          ids.map((id: string) => {
            const row = byId.get(id);
            return { ...row.document, _insertedAt: row._insertedAt };
          })
        );
      });
    });
  }

  _getCachedIds(
    query: any,
    skip: number,
    limit: number,
    sort: Record<string, 1 | -1> | undefined,
    project: Record<string, 0 | 1> | undefined,
    callback: any
  ): void {
    if (!this._cacheCollection || !this._options.cacheLifeTime) {
      callback(undefined);
      return;
    }

    var queryHash = this.cacheKey(query, skip, limit, sort, project);
    var minimumChangeDateTime = new Date();
    minimumChangeDateTime.setMinutes(minimumChangeDateTime.getMinutes() - this._options.cacheLifeTime);
    var minTimeEpoch = minimumChangeDateTime.getTime();

    const filter: Record<string, any> = { _id: queryHash, createDateTime: { $gt: minTimeEpoch } };
    this._options.activeCache.forEach((entry: { key: string }) => {
      if (entry.key === queryHash) delete filter.createDateTime;
    });
    this._cacheCollection.find(filter).toArray(function (err: Error | null, result: any) {
      var hasResult = result && result[0];

      if (!hasResult) {
        callback(undefined);
        return;
      }
      callback(result[0].resultSet);
    });
  }
}

export = HybridCollection;
