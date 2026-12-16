var ViewDb = require('..');
var _ = require('lodash');

describe('Observe', () => {
  it('retries a failed initial read and preserves the snapshot on later failures', async () => {
    const { EventEmitter } = require('node:events');
    const collection = new EventEmitter();
    const callbacks = [];
    collection._getDocuments = (_query, done) => callbacks.push(done);
    const init = vi.fn();
    const changed = vi.fn();
    const handle = new ViewDb.Observer({ query: {} }, {}, collection, { init, changed });
    callbacks.shift()(new Error('initial read interrupted'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const original = { _id: 'a', held: false };
    callbacks.shift()(null, [original]);
    expect(init).toHaveBeenCalledExactlyOnceWith([original]);
    collection.emit('change');
    callbacks.shift()(new Error('refresh interrupted'));
    collection.emit('change');
    const updated = { _id: 'a', held: true };
    callbacks.shift()(null, [updated]);
    expect(changed).toHaveBeenCalledExactlyOnceWith(original, updated, 0);
    collection.emit('change');
    handle.stop();
    callbacks.shift()(null, [original]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('cancels the scheduled initial retry when the observer stops', () => {
    vi.useFakeTimers();
    const { EventEmitter } = require('node:events');
    const collection = new EventEmitter();
    const rows = [{ _id: 'a' }];
    collection._getDocuments = vi.fn((_query, done) => done(null, rows)).mockImplementationOnce((_query, done) => done(new Error('initial read interrupted')));
    const stoppedInit = vi.fn();
    const activeInit = vi.fn();
    const observe = (init) => new ViewDb.Observer({ query: {} }, {}, collection, { init });
    const handle = observe(stoppedInit);
    try {
      handle.stop();
      const active = observe(activeInit);
      vi.runOnlyPendingTimers();
      expect(collection._getDocuments).toHaveBeenCalledTimes(2);
      expect(stoppedInit).not.toHaveBeenCalled();
      expect(activeInit).toHaveBeenCalledExactlyOnceWith(rows);
      active.stop();
    } finally {
      handle.stop();
      vi.useRealTimers();
    }
  });

  it('#observe with insert', () =>
    new Promise((resolve, reject) => {
      var store = new ViewDb();
      store.open().then(function () {
        var cursor = store.collection('dollhouse').find({});
        var handle = cursor.observe({
          added: function (x) {
            expect(x._id).toBe('echo');
            handle.stop();
            resolve();
          }
        });
        store.collection('dollhouse').insert({ _id: 'echo' });
      });
    }));
  it('#observe with query and insert', () =>
    new Promise((resolve, reject) => {
      var store = new ViewDb();
      store.open().then(function () {
        store.collection('dollhouse').insert({ _id: 'echo' });
        var cursor = store.collection('dollhouse').find({ _id: 'echo2' });
        cursor.observe({
          added: function (x) {
            expect(x._id).toBe('echo2');
            resolve();
          }
        });
        store.collection('dollhouse').insert({ _id: 'echo2' });
      });
    }));
  it('#observe with query and update', () =>
    new Promise((resolve, reject) => {
      var store = new ViewDb();
      store.open().then(function () {
        var cursor = store.collection('dollhouse').find({ _id: 'echo' });
        var handle = cursor.observe({
          added: function (x) {
            expect(x.age).toBe(10);
            expect(x._id).toBe('echo');
          },
          changed: function (o, n) {
            expect(o.age).toBe(10);
            expect(n.age).toBe(100);
            handle.stop();
            resolve();
          }
        });

        store.collection('dollhouse').insert({ _id: 'echo', age: 10 }, function () {
          store.collection('dollhouse').save({ _id: 'echo', age: 100 });
        });
      });
    }));
  it('#observe with query and skip', () =>
    new Promise((resolve, reject) => {
      var store = new ViewDb();
      store.open().then(function () {
        store.collection('dollhouse').insert({ _id: 'echo' });
        store.collection('dollhouse').insert({ _id: 'echo2' });
        store.collection('dollhouse').insert({ _id: 'echo3' });
        var cursor = store.collection('dollhouse').find({});
        var skip = 0;
        cursor.limit(1);
        var realDone = _.after(3, function () {
          cursor.toArray(function (err, res) {
            expect(res.length).toBe(0);
            handle.stop();
            resolve();
          });
        });
        var handle = cursor.observe({
          added: function () {
            cursor.skip(++skip);
            realDone();
          }
        });
      });
    }));
  it('#observe with no results', () =>
    new Promise((resolve, reject) => {
      var store = new ViewDb();
      store.open().then(function () {
        var cursor = store.collection('dollhouse').find({});
        var handle = cursor.observe({
          init: function (coll) {
            expect(coll.length).toBe(0);
            handle.stop();
            resolve();
          }
        });
      });
    }));
  it('#observe with init after one insert', () =>
    new Promise((resolve, reject) => {
      var store = new ViewDb();
      store.collection('dollhouse').insert({ _id: 'echo' }, function () {
        store.open().then(function () {
          var cursor = store.collection('dollhouse').find({});
          var handle = cursor.observe({
            init: function (coll) {
              expect(coll.length).toBe(1);
              handle.stop();
              resolve();
            }
          });
        });
      });
    }));
  it('#observe with one insert after init', () =>
    new Promise((resolve, reject) => {
      var store = new ViewDb();
      store.open().then(function () {
        var cursor = store.collection('dollhouse').find({});
        var handle = cursor.observe({
          init: function (coll) {
            expect(coll.length).toBe(0);
          },
          added: function (a) {
            expect(a._id).toBe('echo');
            handle.stop();
            resolve();
          }
        });
      });
      setTimeout(function () {
        store.collection('dollhouse').insert({ _id: 'echo' });
      }, 5);
    }));
  it('#observe with query update', () =>
    new Promise((resolve, reject) => {
      const store = new ViewDb();
      store.open().then(() => {
        const cursor = store.collection('dollhouse').find({});
        const handle = cursor.observe({
          init: (docs) => {
            expect(docs.length).toBe(0);
          },
          added: (doc) => {
            expect(doc._id).toMatch(/^echo/);
          },
          changed: (found, e) => {
            expect(found).toEqual({ _id: 'echo1', name: 'marco' });
            expect(e).toEqual({ _id: 'echo1', name: 'marco', data: 'changed' });

            handle.stop();
            resolve();
          },
          removed: (doc) => {
            expect(doc).toEqual({ _id: 'echo3', name: 'polo' });

            store.collection('dollhouse').save([{ _id: 'echo3', name: 'polo', data: 'changed' }], () => {
              store.collection('dollhouse').save([{ _id: 'echo1', name: 'marco', data: 'changed' }]);
            });
          }
        });

        store.collection('dollhouse').insert(
          [
            { _id: 'echo1', name: 'marco' },
            { _id: 'echo2', name: 'marco' },
            { _id: 'echo3', name: 'polo' }
          ],
          () => {
            cursor.updateQuery({ name: 'marco' });
          }
        );
      });
    }));
});
