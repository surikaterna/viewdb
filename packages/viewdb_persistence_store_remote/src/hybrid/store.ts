import _ = require('lodash');
import Promise = require('bluebird');
import Collection = require('./collection');

interface HybridStoreOptions {
  syncWrites: boolean;
  cacheReads: boolean;
  localFirst: boolean;
  throwRemoteErr: boolean;
  throttleObserveRefresh: number;
  cacheLifeTime: number;
  cacheQueries: boolean;
  localOnlyCollections: Set<string>;
  cacheCollectionName: string;
  projectedDocumentsCollection: string;
}

var defaultOptions: HybridStoreOptions = {
  syncWrites: false, // if local writes should be sent over the wire to remote
  cacheReads: true, // when reading remote documents should they be stored in the local db
  localFirst: true, // when reading documents should we return the locally cached ones first and then the remote ones when they arrive
  throwRemoteErr: false, // if remote throws should we swallow them or throw them to client
  throttleObserveRefresh: 200,
  cacheLifeTime: 2, // Time in minutes that the cache should be alive
  cacheQueries: false,
  localOnlyCollections: new Set<string>(),
  cacheCollectionName: '_cache',
  projectedDocumentsCollection: '_projected_cache'
};

class HybridStore {
  _local: any;
  _remote: any;
  _options: HybridStoreOptions;
  _collections: Record<string, any>;
  private activeCache = new Map<object, { key: string; collection: any; rows: { _id: string }[] }>();

  constructor(local: any, remote: any, options?: Partial<HybridStoreOptions>) {
    this._local = local;
    this._remote = remote;
    this._options = _.defaults(options || {}, defaultOptions);
    this._collections = {};

    if (this._options.cacheQueries) {
      this._collections[this._options.cacheCollectionName] = local.collection(this._options.cacheCollectionName);
      this._collections[this._options.projectedDocumentsCollection] = local.collection(this._options.projectedDocumentsCollection);
      setInterval(this._cleanCachedData.bind(this), 1000 * 60 * 30); // Clean every 30 minutes
    }
  }

  open(): PromiseLike<HybridStore> {
    var self = this;
    var storesToOpen: any[] = [];
    if (this._local.open) {
      storesToOpen.push(this._local.open());
    }
    if (this._remote.open) {
      storesToOpen.push(this._remote.open());
    }

    return Promise.all(storesToOpen).then(function () {
      return self;
    });
  }

  collection(name: string, callback?: (collection: any) => void): any {
    var collection = this._collections[name];
    if (!collection) {
      var local = this._local.collection(name);

      if (this._options.localOnlyCollections.has(name)) {
        this._collections[name] = local;
      } else {
        var remote = this._remote.collection(name);
        this._collections[name] = new Collection(
          local,
          remote,
          name,
          { ...this._options, activeCache: this.activeCache },
          this._collections[this._options.cacheCollectionName],
          this._collections[this._options.projectedDocumentsCollection]
        );
      }

      collection = this._collections[name];
    }
    if (callback) {
      callback(collection);
    }
    return collection;
  }

  _cleanCachedData(): void {
    var self = this;
    var minimumChangeDateTime = new Date();
    minimumChangeDateTime.setMinutes(minimumChangeDateTime.getMinutes() - this._options.cacheLifeTime);
    var maxTimeEpoch = minimumChangeDateTime.getTime();

    const activeQueries = new Set<string>();
    const activeDocuments = new Map<any, Set<string>>();
    this.activeCache.forEach(({ key, collection, rows }) => {
      activeQueries.add(key);
      let ids = activeDocuments.get(collection);
      if (!ids) {
        ids = new Set();
        activeDocuments.set(collection, ids);
      }
      for (const row of rows) ids.add(row._id);
    });

    this._cleanCollection(this._collections[this._options.cacheCollectionName], maxTimeEpoch, activeQueries, 'createDateTime');

    _.forEach(this._collections, function (collection: any, collectionName: string) {
      if (collectionName === self._options.cacheCollectionName) {
        return;
      }

      const local = collection._local || collection;
      self._cleanCollection(local, maxTimeEpoch, activeDocuments.get(local));
    });
  }

  _cleanCollection(collection: any, maxEpoch: number, retained?: Set<string>, propertyName = '_insertedAt'): void {
    const filter: Record<string, any> = { [propertyName]: { $lt: maxEpoch } };
    if (retained?.size) filter._id = { $nin: Array.from(retained) };
    collection.remove(filter, null, function () {});
  }
}

export = HybridStore;
