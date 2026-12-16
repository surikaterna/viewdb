var Store = require('../../dist/hybrid/store');
var LocalStore = require('viewdb/dist/inmemory/store');
var should = require('should');
var Cursor = require('viewdb').Cursor;

describe('Store', function () {
  it('caches the latest empty snapshot when row persistence is still pending', async () => {
    const local = new LocalStore();
    const rows = local.collection('alfa');
    const originalSave = rows.save.bind(rows);
    const writes = [];
    vi.spyOn(rows, 'save').mockImplementation((docs, options, done) => {
      originalSave(docs, options);
      if (done) writes.push(() => done(null));
    });
    let observerOptions;
    const remote = {
      collection: () => ({
        find: () => ({
          observe: (options) => {
            observerOptions = options;
            return { stop() {} };
          }
        })
      })
    };
    const collection = new Store(local, remote, { cacheQueries: true, throttleObserveRefresh: 0 }).collection('alfa');
    const observer = collection.find({}).observe({});
    try {
      await vi.waitFor(() => expect(observerOptions).toBeDefined());
      const a = { _id: 'a', version: 1 };
      const b = { _id: 'b', version: 1 };
      observerOptions.init([a, b]);
      observerOptions.removed(a, 0);
      observerOptions.removed(b, 0);
      for (const complete of writes) complete();
      const result = await new Promise((resolve, reject) => {
        collection.find({}).toArray((err, docs) => (err ? reject(err) : resolve(docs)));
      });
      expect(result).toEqual([]);
    } finally {
      observer.stop();
    }
  });

  it('preserves an unversioned edit submitted after two pending snapshots', async () => {
    const local = new LocalStore();
    const rows = local.collection('alfa');
    const save = rows.save.bind(rows);
    const writes = [];
    vi.spyOn(rows, 'save').mockImplementation((docs, options, done) => {
      writes.push(() => save(docs, options, done));
    });
    const collection = new Store(local, new LocalStore(), { cacheQueries: true }).collection('alfa');
    const cache = (held) => collection._cacheQuery({}, 0, undefined, undefined, undefined, [{ _id: 'a', held }]);
    cache(false);
    cache(false);
    collection.save({ _id: 'a', held: true });
    for (const write of writes) write();
    const result = await new Promise((resolve) => collection.find({}).toArray((_err, docs) => resolve(docs)));
    expect(result).toEqual([expect.objectContaining({ _id: 'a', held: true })]);
  });

  it('does not initialize from a cache lookup for a superseded query', () => {
    const local = new LocalStore();
    const remote = new LocalStore();
    const collection = new Store(local, remote, { cacheQueries: true }).collection('alfa');
    const pending = new Map();
    vi.spyOn(collection, '_getCachedData').mockImplementation((query, _skip, _limit, _sort, _project, done) => pending.set(query._id, done));
    vi.spyOn(remote.collection('alfa'), 'find').mockReturnValue({ _query: {}, _refresh() {}, observe: () => ({ stop() {} }) });
    const cursor = collection.find({ _id: 'a' });
    const init = vi.fn();
    const observer = cursor.observe({ init });
    try {
      cursor.updateQuery({ _id: 'b' });
      pending.get('a')(null, [{ _id: 'a' }]);
      expect(init).not.toHaveBeenCalled();
      pending.get('b')(null, [{ _id: 'b' }]);
      expect(init).toHaveBeenCalledExactlyOnceWith([{ _id: 'b' }]);
    } finally {
      observer.stop();
    }
  });

  it('does not persist fallback rows after an interrupted read', async () => {
    const local = new LocalStore();
    local.collection('alfa').insert({ _id: 'a', held: false });
    let fail;
    const remote = {
      collection: () => ({
        find: () => ({
          toArray: (done) => {
            fail = done;
          }
        })
      })
    };
    const collection = new Store(local, remote, { cacheQueries: true }).collection('alfa');
    await new Promise((resolve) => collection.find({}).toArray(resolve));
    collection.save({ _id: 'a', held: true });
    fail(new Error('interrupted'));
    const rows = await new Promise((resolve) =>
      local
        .collection('alfa')
        .find({})
        .toArray((_err, result) => resolve(result))
    );
    expect(rows).toEqual([{ _id: 'a', held: true }]);
    expect(
      await new Promise((resolve) => collection._getCachedData({}, 0, undefined, undefined, undefined, (_err, result) => resolve(result)))
    ).toBeUndefined();
  });

  it('expires the old cached query after updateQuery and retains the replacement', async () => {
    vi.useFakeTimers();
    try {
      const local = new LocalStore();
      const remote = new LocalStore();
      remote.collection('alfa').insert({ _id: 'b' });
      const collection = new Store(local, remote, { cacheQueries: true }).collection('alfa');
      const a = { _id: 'a' };
      const b = { _id: 'b' };
      collection._cacheQuery(a, 0, undefined, undefined, undefined, []);
      const cursor = collection.find(a);
      let observer;
      await new Promise((resolve) => {
        observer = cursor.observe({ init: resolve });
      });
      await vi.advanceTimersByTimeAsync(0);
      cursor.updateQuery(b);
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      const readCache = (query) =>
        new Promise((resolve) => collection._getCachedData(query, 0, undefined, undefined, undefined, (_err, rows) => resolve(rows)));
      expect(await readCache(a)).toBeUndefined();
      expect(await readCache(b)).toEqual([expect.objectContaining({ _id: 'b' })]);
      observer.stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it('retains an observed cached query without overwriting offline edits', async () => {
    vi.useFakeTimers();
    try {
      const local = new LocalStore();
      const remote = { collection: () => ({ find: () => ({ observe: () => ({ stop() {} }) }) }) };
      const store = new Store(local, remote, { cacheQueries: true, cacheLifeTime: 2 });
      const collection = store.collection('alfa');
      collection._cacheQuery({}, 0, undefined, undefined, undefined, [{ _id: 'a', held: false, version: 1 }]);
      await vi.advanceTimersByTimeAsync(0);
      const readCache = () => new Promise((resolve) => collection._getCachedData({}, 0, undefined, undefined, undefined, (_err, rows) => resolve(rows)));
      let observer;
      await new Promise((resolve) => {
        observer = collection.find({}).observe({ init: resolve });
      });
      const [cached] = await readCache();
      collection.save({ ...cached, held: true, version: 2 });
      collection._cacheQuery({}, 0, undefined, undefined, undefined, [{ _id: 'a', held: false, version: 1 }]);
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(await readCache()).toEqual([expect.objectContaining({ _id: 'a', held: true })]);
      observer.stop();
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(await readCache()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it('should cache', () =>
    new Promise((resolve, reject) => {
      var localStore = new LocalStore();
      var remoteStore = new LocalStore();

      remoteStore.collection('alfa').insert({ id: 'abc' }, function () {
        var hcursor = new Store(localStore, remoteStore, { cacheQueries: true });
        hcursor
          .collection('alfa')
          .find({})
          .toArray(function (err, res) {
            if (res.length > 0) {
              // Caching of data is not sync action, wait for next tick before fetching data
              setTimeout(function () {
                hcursor.collection('alfa')._getCachedData({}, undefined, undefined, undefined, undefined, function (err, data) {
                  data.length.should.equal(1);
                  resolve();
                });
              });
            }
          });
      });
    }));

  it('isolates projected rows by collection and projection, including during cleanup', async () => {
    vi.useFakeTimers();
    let handle;
    try {
      const local = new LocalStore();
      const remote = { collection: () => ({ find: () => ({ observe: () => ({ stop() {} }) }) }) };
      const store = new Store(local, remote, { cacheQueries: true });
      const first = store.collection('alfa');
      const second = store.collection('bravo');
      const name = { name: 1 };
      const held = { held: 1 };
      first._cacheQuery({}, 0, undefined, undefined, name, [{ _id: 'same', name: 'Alfa' }]);
      first._cacheQuery({}, 0, undefined, undefined, held, [{ _id: 'same', held: true }]);
      second._cacheQuery({}, 0, undefined, undefined, name, [{ _id: 'same', name: 'Bravo' }]);
      const read = (collection, projection) =>
        new Promise((resolve, reject) => {
          collection._getCachedData({}, 0, undefined, undefined, projection, (err, rows) => (err ? reject(err) : resolve(rows)));
        });
      expect(await read(first, name)).toEqual([{ _id: 'same', name: 'Alfa', _insertedAt: Date.now() }]);
      expect(await read(first, held)).toEqual([{ _id: 'same', held: true, _insertedAt: Date.now() }]);
      expect(await read(second, name)).toEqual([{ _id: 'same', name: 'Bravo', _insertedAt: Date.now() }]);
      const cached = await new Promise((resolve) => {
        handle = first.find({}).project(name).observe({ init: resolve });
      });
      expect(cached).toEqual([expect.objectContaining({ _id: 'same', name: 'Alfa' })]);
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(await read(first, name)).toEqual([expect.objectContaining({ _id: 'same', name: 'Alfa' })]);
      expect(await read(first, held)).toBeUndefined();
      expect(await read(second, name)).toBeUndefined();
      handle.stop();
      handle = undefined;
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(await read(first, name)).toBeUndefined();
    } finally {
      handle?.stop();
      vi.useRealTimers();
    }
  });

  it('should cache projected data separate', () =>
    new Promise((resolve, reject) => {
      Cursor.prototype.project = function (project) {
        this._project = project;
        return this;
      };
      var localStore = new LocalStore();
      var remoteStore = new LocalStore();

      remoteStore.collection('alfa').insert({ id: 'abc', property: 'def' }, function () {
        var hcursor = new Store(localStore, remoteStore, { cacheQueries: true });
        hcursor
          .collection('alfa')
          .find({ id: 'abc' })
          .project({ id: 1 })
          .toArray(function (err, res) {
            if (res.length > 0) {
              // Caching of data is not sync action, wait for next tick before fetching data
              setTimeout(function () {
                hcursor
                  .collection('alfa')
                  .find({ id: 'abc' })
                  .toArray(function (err2, projectedRes) {
                    if (projectedRes.length > 0) {
                      setTimeout(function () {
                        hcursor.collection('alfa')._getCachedData({ id: 'abc' }, undefined, undefined, undefined, undefined, function (_err, data) {
                          hcursor.collection('alfa')._getCachedData({ id: 'abc' }, undefined, undefined, undefined, { id: 1 }, function (_err2, projectedData) {
                            data.length.should.equal(1);
                            projectedData.length.should.equal(1);
                            projectedData[0]._insertedAt.should.be.belowOrEqual(data[0]._insertedAt);
                            resolve();
                          });
                        });
                      });
                    }
                  });
              });
            }
          });
      });
    }));

  it('should call remote if cache is no longer correct', () =>
    new Promise((resolve, reject) => {
      var localStore = new LocalStore();
      var remoteStore = new LocalStore();

      remoteStore.collection('alfa').insert({ id: 'abc' }, function () {
        var hcursor = new Store(localStore, remoteStore, { cacheQueries: true });

        hcursor
          .collection('alfa')
          .find({})
          .toArray(function (err, res) {
            if (res.length > 0) {
              setTimeout(function () {
                hcursor.collection('alfa')._getCachedData({}, undefined, undefined, undefined, undefined, function (err, data) {
                  data.length.should.equal(1);
                });
              });
            }
          });

        var iterations = 0;
        setTimeout(function () {
          hcursor._local._collections._cache._documents[0].resultSet = ['xyz'];
          hcursor._collections._cache._documents.resultSet = ['xyz'];
          hcursor
            .collection('alfa')
            .find({})
            .toArray(function (err, res) {
              iterations += 1;
              res.length.should.equal(1);
              if (iterations > 1 || res.length === 0) {
                resolve();
              }
            });
        });
      });
    }));
});
