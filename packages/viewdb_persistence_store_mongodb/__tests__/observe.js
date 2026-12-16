var MongoClient = require('mongodb').MongoClient;
var ViewDb = require('viewdb');
var Store = require('../dist/store');
var Observer = require('../dist/observe');

describe('Observe', function () {
  const COLLECTION_NAME = 'observe';

  let _mongoClient;
  let _db;

  const getDb = () => _db;
  const getVDb = () => new ViewDb(new Store(getDb()));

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

  it('#observe with query and update', async () => {
    const store = getVDb();
    await store.open();
    const collection = store.collection(COLLECTION_NAME);
    const original = { _id: 'echo', age: 10 };
    const updated = { ...original, age: 100 };
    const added = vi.fn();
    const changed = vi.fn();
    const handle = collection.find({ _id: original._id }).observe({ added, changed });
    try {
      await collection.insert(original);
      await vi.waitFor(() => expect(added).toHaveBeenCalledExactlyOnceWith(original, 0));
      await collection.save(updated);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(original, updated, 0));
    } finally {
      await handle.stop();
    }
  });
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
  it('#observe with remove', async () => {
    const store = getVDb();
    await store.open();
    const collection = store.collection(COLLECTION_NAME);
    const document = { _id: 'echo' };
    const added = vi.fn();
    const removed = vi.fn();
    const handle = collection.find({}).observe({ added, removed });
    try {
      await collection.insert(document);
      await vi.waitFor(() => expect(added).toHaveBeenCalledExactlyOnceWith(document, 0));
      await collection.remove({ _id: document._id });
      await vi.waitFor(() => expect(removed).toHaveBeenCalledExactlyOnceWith(document, 0));
    } finally {
      await handle.stop();
    }
  });
  it('#observe with query and insert', async () => {
    const store = getVDb();
    await store.open();
    const collection = store.collection(COLLECTION_NAME);
    await collection.insert({ _id: 'echo1' });
    const added = vi.fn();
    const document = { _id: 'echo2' };
    const handle = collection.find({ _id: document._id }).observe({ added });
    try {
      await collection.insert({ _id: 'echo4' });
      await collection.insert(document);
      await vi.waitFor(() => expect(added).toHaveBeenCalledExactlyOnceWith(document, 0));
    } finally {
      await handle.stop();
    }
  });
  it('#observe with query and skip', async () => {
    const store = getVDb();
    await store.open();
    const collection = store.collection(COLLECTION_NAME);
    const rows = ['echo', 'echo2', 'echo3'].map((_id) => ({ _id }));
    await collection.insert(rows);
    const cursor = collection.find({}).sort({ _id: 1 }).limit(1);
    const added = vi.fn();
    const removed = vi.fn();
    const handle = cursor.observe({ added, removed });
    try {
      for (const [index, document] of rows.entries()) {
        await vi.waitFor(() => expect(added).toHaveBeenNthCalledWith(index + 1, document, 0));
        cursor.skip(index + 1);
        await vi.waitFor(() => expect(removed).toHaveBeenNthCalledWith(index + 1, document, 0));
      }
      expect(added).toHaveBeenCalledTimes(rows.length);
      expect(await cursor.toArray()).toEqual([]);
    } finally {
      await handle.stop();
    }
  });

  it('removes the correct projected row when the projection excludes its identity', async () => {
    const store = getVDb();
    await store.open();
    const collection = store.collection(COLLECTION_NAME);
    await collection.insert([
      { _id: 'a', name: 'same' },
      { _id: 'b', name: 'same' }
    ]);
    const init = vi.fn();
    const removed = vi.fn();
    const handle = collection.find({}).sort({ _id: 1 }).project({ _id: 0, name: 1 }).observe({ init, removed });
    try {
      await vi.waitFor(() => expect(init).toHaveBeenCalledExactlyOnceWith([{ name: 'same' }, { name: 'same' }]));
      await collection.deleteOne({ _id: 'b' });
      await vi.waitFor(() => expect(removed).toHaveBeenCalledExactlyOnceWith({ name: 'same' }, 1));
    } finally {
      await handle.stop();
    }
  });

  it.each([false, true])('does not publish a failed oplog baseline (stopped: %s)', (stopped) => {
    vi.useFakeTimers();
    const rows = [{ _id: 'a', held: true }];
    const init = vi.fn();
    const listen = vi.fn(() => ({ dispose() {} }));
    const read = vi.fn((_query, done) => done(null, rows)).mockImplementationOnce((_query, done) => done(new Error('interrupted')));
    const collection = { _collection: { s: { namespace: 'observe' } }, _getDocuments: read };
    const handle = new Observer({ query: {} }, {}, collection, { init }, { listen });
    try {
      expect(init).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
      if (stopped) handle.stop();
      vi.runOnlyPendingTimers();
      if (stopped) {
        expect(init).not.toHaveBeenCalled();
        expect(listen).not.toHaveBeenCalled();
      } else {
        expect(init).toHaveBeenCalledExactlyOnceWith(rows);
        expect(listen).toHaveBeenCalledTimes(1);
      }
    } finally {
      handle.stop();
      vi.useRealTimers();
    }
  });

  it('preserves the full oplog insert when the projection is empty', () => {
    const added = vi.fn();
    const collection = {
      _collection: { s: { namespace: 'observe' } },
      _getDocuments: (_query, done) => done(null, [])
    };
    let emit;
    const oplogListener = {
      listen(_namespace, onOperation, context) {
        emit = onOperation.bind(context);
        return { dispose() {} };
      }
    };
    const handle = new Observer({ query: {} }, { project: {} }, collection, { added }, oplogListener);
    try {
      emit({ op: 'i', o: { _id: 'a', name: 'new', details: { active: true } } });
      expect(added).toHaveBeenCalledExactlyOnceWith({ _id: 'a', name: 'new', details: { active: true } }, 0);
    } finally {
      handle.stop();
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

  it('#oplog observe stop before initial load prevents listener registration', async () => {
    var loadInitialCallback;
    var listenCalls = 0;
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
        listenCalls++;
        return {
          dispose: function () {}
        };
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

    expect(listenCalls).toBe(0);
    expect(initCalls).toBe(0);
  });
});
