var Store = require('../../dist/hybrid/store');
var LocalStore = require('viewdb/dist/inmemory/store');
var should = require('should');
var Cursor = require('viewdb').Cursor;

describe('Store', function () {
  it.each([false, true])('initializes a read-then-observe consumer with rows (warm cache: %s)', async (warm) => {
    const local = new LocalStore();
    const remote = new LocalStore();
    const before = { _id: 'sailing', held: false };
    const after = { ...before, held: true };
    remote.collection('alfa').save(before);
    const collection = new Store(local, remote, { cacheQueries: true, localFirst: false, throttleObserveRefresh: 0 }).collection('alfa');
    const read = (callback) => collection.find({}).toArray(callback);
    if (warm) await new Promise((resolve) => read(resolve));
    if (warm) remote.collection('alfa').save(after);
    let handle;
    const initial = vi.fn();
    const changed = vi.fn();
    try {
      await new Promise((resolve) => {
        read(() => {
          handle = collection.find({}).observe({
            init: (rows) => {
              initial(rows);
              resolve();
            },
            changed
          });
        });
      });
      expect(initial).toHaveBeenCalledExactlyOnceWith([expect.objectContaining(before)]);
      if (warm) {
        await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(before), expect.objectContaining(after), 0));
      }
    } finally {
      handle?.stop();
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
