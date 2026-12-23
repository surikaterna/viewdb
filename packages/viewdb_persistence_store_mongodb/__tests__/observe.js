var _ = require('lodash');
var { MongoClient, ObjectId } = require('mongodb');
var ViewDb = require('viewdb');
var Store = require('../dist/store');
var Observer = require('../dist/observe');

describe('Observe', function () {
  const COLLECTION_NAME = 'observe';

  let _mongoClient;
  let _db;

  const getDb = () => _db;
  const getVDb = () => new ViewDb(new Store(getDb()));

  function getObserverCollection(mode) {
    let operation;
    class OplogListener {
      listen(_namespace, listener, context) {
        operation = listener.bind(context);
        return { dispose() {} };
      }
    }
    return {
      collection: new Store(_db, mode === 'oplog', OplogListener).collection(COLLECTION_NAME),
      notifyOplog(event) {
        operation?.(event);
      }
    };
  }

  beforeAll(async () => {
    const mongoClient = await MongoClient.connect(global.__MONGO_URI__);
    const db = await mongoClient.db('db_test_suite');

    _mongoClient = mongoClient;
    _db = db;
  });

  beforeEach(async () => {
    try {
      await _db.collection(COLLECTION_NAME).drop();
    } catch (err) {
      // No-op
    }
  });

  afterAll(async () => {
    await _mongoClient.close();
  });

  it('#observe with query and update', () =>
    new Promise((resolve, reject) => {
      var store = getVDb();
      store.open().then(function () {
        var cursor = store.collection(COLLECTION_NAME).find({ _id: 'echo' });
        var handle = cursor.observe({
          added: function (x) {
            expect(x.age).toBe(10);
            expect(x._id).toBe('echo');
          },
          changed: function (asis, tobe) {
            expect(asis.age).toBe(10);
            expect(tobe.age).toBe(100);
            handle.stop();
            resolve();
          }
        });
        store.collection(COLLECTION_NAME).insert({ _id: 'echo', age: 10 }, function () {
          store.collection(COLLECTION_NAME).save({ _id: 'echo', age: 100 }, function () {});
        });
      });
    }));
  it('#observe with insert', () =>
    new Promise((resolve, reject) => {
      var handle;
      var store = getVDb();
      store.open().then(function () {
        var collection = store.collection(COLLECTION_NAME);
        var cursor = collection.find({});
        handle = cursor.observe({
          added: function (x) {
            expect(x._id).toBe('echo');
            handle.stop();
            resolve();
          }
        });
        collection.insert({ _id: 'echo' });
      });
    }));
  it('#observe with remove', () =>
    new Promise((resolve, reject) => {
      var realDone = _.after(2, resolve);
      var store = getVDb();
      store.open().then(function () {
        var cursor = store.collection(COLLECTION_NAME).find({});
        var handle = cursor.observe({
          added: function (x) {
            expect(x._id).toBe('echo');
            realDone();
          },
          removed: function () {
            handle.stop();
            realDone();
          }
        });
        var coll = store.collection(COLLECTION_NAME);
        coll.insert({ _id: 'echo' }, function () {
          coll.remove({ _id: 'echo' }, function () {});
        });
      });
    }));
  it('#observe with query and insert', () =>
    new Promise((resolve, reject) => {
      var store = getVDb();
      store.open().then(function () {
        store.collection(COLLECTION_NAME).insert({ _id: 'echo1' }, function () {
          var cursor = store.collection(COLLECTION_NAME).find({ _id: 'echo2' });
          var handle = cursor.observe({
            added: function (x) {
              expect(x._id).toBe('echo2');
              resolve();
              handle.stop();
            }
          });
        });
        store.collection(COLLECTION_NAME).insert({ _id: 'echo4' }, function () {
          store.collection(COLLECTION_NAME).insert({ _id: 'echo2' });
        });
      });
    }));
  it('#observe with query and skip', () =>
    new Promise((resolve, reject) => {
      var store = getVDb();
      store.open().then(function () {
        store.collection(COLLECTION_NAME).insert({ _id: 'echo' });
        store.collection(COLLECTION_NAME).insert({ _id: 'echo2' });
        store.collection(COLLECTION_NAME).insert({ _id: 'echo3' });
        var cursor = store.collection(COLLECTION_NAME).find({});
        var skip = 0;
        var handle;
        cursor.limit(1);
        var realDone = _.after(3, function () {
          cursor.toArray(function (err, res) {
            expect(res).toHaveLength(0);
            handle.stop();
            resolve();
          });
        });

        handle = cursor.observe({
          added: function () {
            cursor.skip(++skip);
            realDone();
          }
        });
      });
    }));

  it.each(['legacy', 'oplog'])('#%s observe preserves projected duplicates and hides their IDs', async (mode) => {
    const first = { _id: new ObjectId(), active: true, held: false, rank: 1 };
    const second = { _id: new ObjectId(), active: true, held: false, rank: 2 };
    const third = { _id: new ObjectId(), active: true, held: false, rank: 3 };
    await _db.collection(COLLECTION_NAME).insertMany([first, second]);

    const { collection, notifyOplog } = getObserverCollection(mode);
    const projection = Object.freeze({ _id: 0, held: 1 });
    const init = vi.fn();
    const added = vi.fn();
    const changed = vi.fn();
    const moved = vi.fn();
    const removed = vi.fn();
    const handle = collection.find({ active: true }).sort({ rank: 1 }).project(projection).observe({ init, added, changed, moved, removed });
    try {
      const held = { held: true };
      const unheld = { held: false };
      await vi.waitFor(() => expect(init).toHaveBeenCalledExactlyOnceWith([unheld, unheld]));

      await collection.insert(third);
      notifyOplog({ op: 'i', o: third });
      await vi.waitFor(() => expect(added).toHaveBeenCalledExactlyOnceWith(unheld, 2));

      await collection.updateOne({ _id: third._id }, { $set: { rank: 0 } });
      notifyOplog({ op: 'u', o: { ...third, rank: 0 } });
      await vi.waitFor(() => expect(moved).toHaveBeenCalledExactlyOnceWith(unheld, 2, 0));

      await collection.updateOne({ _id: second._id }, { $set: held });
      notifyOplog({ op: 'u', o: { ...second, ...held } });
      await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(unheld, held, 2));

      await collection.updateOne({ _id: first._id }, { $set: { active: false } });
      notifyOplog({ op: 'u', o: { ...first, active: false } });
      await vi.waitFor(() => expect(removed).toHaveBeenCalledExactlyOnceWith(unheld, 1));

      await collection.deleteOne({ _id: second._id });
      notifyOplog({ op: 'd', o: { _id: second._id } });
      await vi.waitFor(() =>
        expect(removed.mock.calls).toEqual([
          [unheld, 1],
          [held, 1]
        ])
      );
      expect(added).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(moved).toHaveBeenCalledTimes(1);
    } finally {
      await handle.stop();
    }
  });

  it.each(['legacy', 'oplog'])('#%s observe with an ID-only exclusion distinguishes BSON IDs from strings', async (mode) => {
    const id = new ObjectId('5f6789012345678901234567');
    const initial = { held: false, note: 'retained' };
    await _db.collection(COLLECTION_NAME).insertMany([
      { _id: id, ...initial },
      { _id: id.toHexString(), ...initial }
    ]);

    const { collection, notifyOplog } = getObserverCollection(mode);
    const init = vi.fn();
    const changed = vi.fn();
    const handle = collection.find({}).sort({ _id: 1 }).project({ _id: 0 }).observe({ init, changed });
    try {
      await vi.waitFor(() => expect(init).toHaveBeenCalledExactlyOnceWith([initial, initial]));
      const held = { ...initial, held: true };
      await collection.updateOne({ _id: id }, { $set: { held: true } });
      notifyOplog({ op: 'u', o: { _id: id, ...held } });
      await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(initial, held, 1));
    } finally {
      await handle.stop();
    }
  });

  it('#oplog observe keeps cache index in sync after remove shifts and update', () => {
    var buildDoc = function (id) {
      return {
        _id: id,
        status: 'created',
        shipTo: 'SE'
      };
    };

    var setupObserver = function (initialDocs, options) {
      var capturedHandler;
      var capturedContext;

      var oplogListener = {
        listen: function (namespace, onOperation, context) {
          capturedHandler = onOperation;
          capturedContext = context;

          return {
            dispose: function () {}
          };
        }
      };

      var collection = {
        _collection: {
          s: {
            namespace: {
              db: 'db_test_suite',
              collection: COLLECTION_NAME
            }
          }
        },
        _getDocuments: function (query, cb) {
          cb(null, initialDocs);
        }
      };

      new Observer({ query: {} }, {}, collection, options, oplogListener);

      return {
        observerContext: function () {
          return capturedContext;
        },
        emit: function (payload) {
          capturedHandler.call(capturedContext, payload);
        }
      };
    };

    var docA = buildDoc('A');
    var docB = buildDoc('B');
    var docC = buildDoc('C');

    var addedCalls = [];
    var changedCalls = [];
    var removedCalls = [];

    var observerSetup = setupObserver([docA, docB], {
      added: function (doc, index) {
        addedCalls.push([doc, index]);
      },
      changed: function (asis, doc, index) {
        changedCalls.push([asis, doc, index]);
      },
      removed: function (doc, index) {
        removedCalls.push([doc, index]);
      }
    });

    // Initial load may invoke callbacks through merge(); clear to validate oplog updates only.
    addedCalls = [];
    changedCalls = [];
    removedCalls = [];

    observerSetup.emit({ op: 'i', o: docC });

    var observer = observerSetup.observerContext();

    expect(addedCalls).toHaveLength(1);
    expect(addedCalls[0][0]._id).toBe('C');
    expect(addedCalls[0][1]).toBe(2);
    expect(observer._cacheIndex.get('C')).toBe(2);

    observerSetup.emit({ op: 'd', o: { _id: 'A' } });

    expect(removedCalls).toHaveLength(1);
    expect(removedCalls[0][0]).toEqual({ _id: 'A' });
    expect(removedCalls[0][1]).toBe(0);

    expect(observer._cache).toEqual(['B', 'C']);
    expect(observer._cacheIndex.get('B')).toBe(0);
    expect(observer._cacheIndex.get('C')).toBe(1);

    observerSetup.emit({ op: 'u', o: docB });

    expect(changedCalls).toHaveLength(1);
    expect(changedCalls[0][0]).toBe(null);
    expect(changedCalls[0][1]).toEqual(docB);
    expect(changedCalls[0][2]).toBe(0);
  });

  it('#oplog observe catches writes during the initial snapshot and during catch-up', async (t) => {
    const raw = _db.collection(COLLECTION_NAME);
    const initial = { _id: 'sailing', held: false };
    const held = { ...initial, held: true };
    const released = { ...initial, note: 'released' };
    await raw.insertOne(initial);

    const captures = Array.from({ length: 3 }, () => Promise.withResolvers());
    let reads = 0;
    let operation;
    const oplogListener = {
      listen(_namespace, handle, context) {
        operation = handle.bind(context);
        return { dispose() {} };
      }
    };
    const collection = {
      _collection: raw,
      _getDocuments({ query }, done) {
        const capture = captures[reads++];
        raw
          .find(query)
          .toArray()
          .then(
            (rows) => capture.resolve(() => done(null, rows)),
            (error) => capture.reject(error)
          );
      }
    };
    const init = vi.fn();
    const changed = vi.fn();
    const handle = new Observer({ query: {} }, {}, collection, { init, changed }, oplogListener);
    t.onTestFinished(() => handle.stop());

    const finishInitial = await captures[0].promise;
    await raw.replaceOne({ _id: initial._id }, held);
    operation({ op: 'u', o: held });
    finishInitial();
    expect(init).toHaveBeenCalledExactlyOnceWith([initial]);

    const finishFirstCatchUp = await captures[1].promise;
    await raw.replaceOne({ _id: initial._id }, released);
    operation({ op: 'u', o: released });
    finishFirstCatchUp();
    const finishSecondCatchUp = await captures[2].promise;
    finishSecondCatchUp();
    expect(changed.mock.calls).toEqual([
      [initial, held, 0],
      [held, released, 0]
    ]);

    await raw.replaceOne({ _id: initial._id }, held);
    operation({ op: 'u', o: held });
    expect(changed).toHaveBeenLastCalledWith(null, held, 0);
    expect(reads).toBe(3);
  });

  it('#oplog observe preserves the sorted limit when a change moves a row out of the window', async (t) => {
    const raw = _db.collection(COLLECTION_NAME);
    const first = { _id: 'first', rank: 1 };
    const next = { _id: 'next', rank: 2 };
    await raw.insertMany([first, next]);
    let operation;
    const oplogListener = {
      listen(_namespace, handle, context) {
        operation = handle.bind(context);
        return { dispose() {} };
      }
    };
    const collection = new Store(_db).collection(COLLECTION_NAME);
    const init = vi.fn();
    const added = vi.fn();
    const removed = vi.fn();
    const handle = new Observer({ query: {} }, { sort: { rank: 1 }, limit: 1 }, collection, { init, added, removed }, oplogListener);
    t.onTestFinished(() => handle.stop());
    await vi.waitFor(() => expect(init).toHaveBeenCalledExactlyOnceWith([first]));

    const moved = { ...first, rank: 3 };
    await raw.replaceOne({ _id: first._id }, moved);
    operation({ op: 'u', o: moved });
    await vi.waitFor(() => {
      expect(removed).toHaveBeenCalledExactlyOnceWith(first, 0);
      expect(added).toHaveBeenCalledExactlyOnceWith(next, 0);
    });
  });

  it('#oplog observe stop during initial load disposes the listener without emitting init', async () => {
    var loadInitialCallback;
    const dispose = vi.fn();
    var initCalls = 0;
    var collection = {
      _collection: {
        s: {
          namespace: {
            db: 'db_test_suite',
            collection: COLLECTION_NAME
          }
        }
      },
      _getDocuments: function (query, cb) {
        loadInitialCallback = cb;
      }
    };
    var oplogListener = {
      listen: function () {
        return { dispose };
      }
    };
    var handle = new Observer(
      { query: {} },
      {},
      collection,
      {
        init: function () {
          initCalls++;
        }
      },
      oplogListener
    );

    await handle.stop();
    loadInitialCallback(null, [{ _id: 'late' }]);

    expect(dispose).toHaveBeenCalledOnce();
    expect(initCalls).toBe(0);
  });
});
