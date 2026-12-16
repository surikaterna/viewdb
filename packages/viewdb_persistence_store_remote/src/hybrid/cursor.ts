import Kuery = require('kuery');
import Observe = require('./observe');
import reconcile = require('./reconcile');
import _ = require('lodash');
import TimeTracker = require('./timeTracker');
import RemoteCursor = require('../client/cursor');
import { LoggerFactory } from 'slf';

var LOG = LoggerFactory.getLogger('viewdb:remote:hybrid-cursor');

class HybridCursor {
  _query: any;
  _sort: Record<string, 1 | -1> | undefined;
  _limit: number | undefined;
  _skip: number;
  _skipSet: boolean;
  _local: any;
  _remote: any;
  _findOptions: any;
  _options: any;
  _onCacheUpdateCallback: any;
  _getCachedData: any;
  _project: Record<string, 0 | 1> | undefined;

  constructor(
    query: any,
    local: any,
    remote: any,
    findOptions: any,
    options: any,
    private readonly findLocal: (query: any) => any,
    private readonly findRemote: (query: any) => any
  ) {
    this._query = query;
    this._sort = undefined;
    this._limit = undefined;
    this._skip = 0;
    this._skipSet = false;
    this._local = local;
    this._remote = remote;
    this._findOptions = findOptions;
    this._options = options;
    this._onCacheUpdateCallback = options.onCacheUpdateCallback;
    this._getCachedData = options.getCachedData;
  }

  _toArray(callback: any, query: any, sort: HybridCursor['_sort'], limit: HybridCursor['_limit'], skip: number, project: HybridCursor['_project']): void {
    var self = this;
    var localData: any[] | null = null;
    var remoteData: any[] | null = null;
    var localErr: Error | null = null;
    var remoteErr: Error | null = null;
    const refreshLocal = this._remote instanceof RemoteCursor && this._remote._collection._client.waitsForReadiness;
    var kuery = new Kuery(query);
    const localCursor = () => {
      const cursor = self.findLocal(query);
      if (sort) cursor.sort(sort);
      if (limit) cursor.limit(limit);
      if (skip) cursor.skip(skip);
      return cursor;
    };

    if (sort) {
      kuery.sort(sort);
    }
    if (limit) {
      kuery.limit(limit);
    }
    if (skip) {
      kuery.skip(skip);
    }

    function serverResult(err: Error | null, result: any) {
      if (err) {
        remoteErr = err;
        result = result || [];
        if (self._options.throwRemoteErr) {
          return callback(err);
        }
      }
      remoteData = result;
      if (localData && !err && refreshLocal && self._options.cacheQueries) {
        localCursor().toArray(localResult);
        return;
      }
      if (localData) {
        var combinedResult = kuery.find(reconcile(localData, remoteData!));
        callback(null, combinedResult);
        if (!remoteErr && _.isFunction(self._onCacheUpdateCallback)) {
          self._onCacheUpdateCallback(query, skip, limit, sort, project, combinedResult, refreshLocal);
        }
      }
    }

    function localResult(err: Error | null, result: any) {
      if (err) {
        localErr = err;
        return callback(err, result);
      }

      localData = result;
      if (remoteData || remoteErr) {
        if (!(remoteErr && self._options.throwRemoteErr)) {
          var combinedResult = kuery.find(reconcile(localData!, remoteData || []));
          callback(null, combinedResult);
          if (!remoteErr && _.isFunction(self._onCacheUpdateCallback)) {
            self._onCacheUpdateCallback(query, skip, limit, sort, project, combinedResult, refreshLocal);
          }
        }
      } else {
        if (self._options.localFirst) {
          callback(err, localData);
        }
      }
    }

    const remote = this.findRemote(query);
    if (sort) remote.sort(sort);
    if (limit) remote.limit(limit);
    if (skip) remote.skip(skip);
    if (project && _.isFunction(remote.project)) remote.project(project);

    localCursor().toArray(localResult);
    remote.toArray(serverResult);
  }

  toArray(callback: any): void {
    var self = this;
    var timeTracker = new TimeTracker();
    var wrappedCallback = callback;

    if (this._options.loggingEnabled) {
      wrappedCallback = function () {
        timeTracker.stop();
        var queryTime = timeTracker.getExecutionTime();
        if (queryTime > self._options.queryMaxTime) {
          LOG.warn('Query %j, took longer than allowed max time of %s seconds.', self._query, self._options.queryMaxTime);
        }

        return callback.apply(self, arguments);
      };
    }
    timeTracker.start();
    const { _query: query, _sort: sort, _limit: limit, _skip: skip, _project: project } = this;
    if (this._options.cacheQueries && this._getCachedData) {
      this._getCachedData(query, skip, limit, sort, project, function (err: Error | null, data: any) {
        if (data) {
          wrappedCallback(null, data);
          return;
        }

        self._toArray(wrappedCallback, query, sort, limit, skip, project);
      });
    } else {
      this._toArray(wrappedCallback, query, sort, limit, skip, project);
    }
  }

  _refresh(): void {
    this._remote._refresh();
    this._local._refresh();
  }

  sort(sort: Record<string, 1 | -1>): this {
    this._sort = sort;
    return this;
  }

  limit(limit: number): this {
    this._limit = limit;
    return this;
  }

  skip(skip: number): this {
    this._skip = skip;
    this._skipSet = true;
    return this;
  }

  updateQuery(query: any): void {
    this._local._query.query = query;
    this._remote._query.query = query;
    this._query = query;
    this._refresh();
  }

  _onObserverCacheUpdate(result: any): void {
    if (_.isFunction(this._onCacheUpdateCallback)) {
      this._onCacheUpdateCallback(this._query, this._skip, this._limit, this._sort, this._project, result);
    }
  }

  _getObserverData(callback: any): void {
    this._getCachedData(this._query, this._skip, this._limit, this._sort, this._project, callback);
  }

  _count(options: any, callback: any): void {
    var self = this;
    var timeTracker = new TimeTracker();
    var wrappedCallback = callback;

    if (this._options.loggingEnabled) {
      wrappedCallback = function () {
        timeTracker.stop();
        var queryTime = timeTracker.getExecutionTime();
        if (queryTime > self._options.queryMaxTime) {
          LOG.warn('Count query %j, took longer than allowed max time of %s seconds.', self._query, self._options.queryMaxTime);
        }

        return callback.apply(self, arguments);
      };
    }

    if (this._limit !== undefined) {
      this._local.limit(this._limit);
      this._remote.limit(this._limit);
    }
    if (this._skipSet) {
      this._local.skip(this._skip);
      this._remote.skip(this._skip);
    }

    var hasCountBounds = options && (options.skip !== undefined || options.limit !== undefined);
    timeTracker.start();

    function serverResult(err: Error | null, count: any) {
      if (err) {
        return wrappedCallback(err);
      }
      return wrappedCallback(null, count);
    }

    function localResult(err: Error | null, count: any) {
      if (err) {
        return wrappedCallback(err, count);
      }

      if (self._options.localFirst && !hasCountBounds) {
        wrappedCallback(null, count);
      }
    }

    this._local.count(localResult);
    // The remote client cursor accepts (applySkipLimit, options, callback);
    // a plain ViewDb remote cursor, also supported by HybridStore, accepts only (callback).
    if (this._remote instanceof RemoteCursor) {
      this._remote.count(true, options, serverResult);
    } else {
      this._remote.count(serverResult);
    }
  }

  count(options?: any, callback?: any): void {
    var self = this;
    if (_.isFunction(options)) {
      callback = options;
      options = undefined;
    }

    if (options && (options.skip !== undefined || options.limit !== undefined)) {
      this._count(options, callback);
    } else if (this._getCachedData) {
      this._getCachedData(this._query, this._skip, this._limit, this._sort, this._project, function (err: Error | null, data: any) {
        if (data) {
          callback(null, data.length);
          return;
        }

        self._count(options, callback);
      });
    } else {
      this._count(options, callback);
    }
  }

  observe(options: any): any {
    var sort = this._sort;
    var limit = this._limit;
    var skip = this._skip;

    if (sort) {
      this._local.sort(sort);
      this._remote.sort(sort);
    }
    if (limit) {
      this._local.limit(limit);
      this._remote.limit(limit);
    }
    if (skip) {
      this._local.skip(skip);
      this._remote.skip(skip);
    }
    if (this._project && _.isFunction(this._remote.project)) {
      this._remote.project(this._project);
    }

    var modifiedOptions = options;
    if (this._options.cacheQueries && this._remote instanceof RemoteCursor && this._remote._collection._client.waitsForReadiness) {
      if (this._project?._id !== 0) return new Observe(undefined, this._remote, this._options, options);
      this._remote.project(_.omit(this._project, '_id'));
      const hideId = (row: any) => _.omit(row, '_id');
      return new Observe(undefined, this._remote, this._options, {
        ...options,
        init: options.init && ((rows: any[]) => options.init(rows.map(hideId))),
        added: options.added && ((row: any, index: number) => options.added(hideId(row), index)),
        removed: options.removed && ((row: any, index: number) => options.removed(hideId(row), index)),
        changed: options.changed && ((before: any, after: any, index: number) => options.changed(hideId(before), hideId(after), index)),
        moved: options.moved && ((row: any, from: number, to: number) => options.moved(hideId(row), from, to))
      });
    }
    if (this._options.cacheQueries) {
      modifiedOptions = Object.assign({}, options, { cacheCallback: this._onObserverCacheUpdate.bind(this), getCache: this._getObserverData.bind(this) });
    }

    return new Observe(this._local, this._remote, this._options, modifiedOptions);
  }

  project(project: Record<string, 0 | 1>): this {
    this._project = project;
    return this;
  }
}

export = HybridCursor;
