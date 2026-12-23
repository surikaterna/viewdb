var should = require('should');
var ViewDb = require('viewdb');
var ViewDbSocketServer = require('../../dist/server/server');
var Store = require('../../dist/client/store');
var Client = require('../../dist/client/rr_client');
var SocketMock = require('socket.io-mock');
var HybridStore = require('../..').Hybrid;

describe('Remote server/client', function () {
  var clientVdb, remote, socketServer, socketClient, clientStore, client;
  beforeEach(
    () =>
      new Promise((resolve, reject) => {
        socketServer = new SocketMock();
        socketClient = socketServer.socketClient;
        client = new Client(socketClient);
        clientStore = new Store(client);
        clientVdb = new ViewDb(clientStore);
        remote = new ViewDb();
        var vdbSocketServer = new ViewDbSocketServer(remote, socketServer);
        resolve();
      })
  );
  it('#socketMock should work', () =>
    new Promise((resolve, reject) => {
      socketClient.on('ping', function (message) {
        message.should.equal('Hello');
        socketClient.emit('pong', 'heya');
      });
      socketServer.on('pong', function (message) {
        message.should.equal('heya');
        resolve();
      });
      socketServer.emit('ping', 'Hello');
    }));
  it('#remote query', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo', test: 'success' });
      clientVdb
        .collection('dollhouse')
        .find({ _id: 'echo' })
        .toArray(function (err, res) {
          res[0].test.should.equal('success');
          resolve();
        });
    }));
  it('#remote cursor sort should not trigger refresh when not observing', function () {
    var collection = clientVdb.collection('dollhouse');
    var changes = 0;
    collection.on('change', function () {
      changes++;
    });

    collection.find({ _id: 'echo' }).sort({ _id: 1 });

    changes.should.equal(0);
  });
  it('#remote cursor count', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      clientVdb
        .collection('dollhouse')
        .find({ _id: 'echo' })
        .count(function (err, res) {
          res.should.equal(1);
          resolve();
        });
    }));
  it('#remote cursor count should use skip/limit from cursor', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      remote.collection('dollhouse').insert({ _id: 'echo3' });
      clientVdb
        .collection('dollhouse')
        .find({})
        .skip(1)
        .limit(1)
        .count(function (err, res) {
          res.should.equal(1);
          resolve();
        });
    }));
  it('#remote cursor count should use skip from options', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      remote.collection('dollhouse').insert({ _id: 'echo3' });
      clientVdb
        .collection('dollhouse')
        .find({})
        .count({}, { skip: 1 }, function (err, res) {
          res.should.equal(2);
          resolve();
        });
    }));
  it('#remote cursor count should use limit from options', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      remote.collection('dollhouse').insert({ _id: 'echo3' });
      clientVdb
        .collection('dollhouse')
        .find({})
        .count({}, { limit: 2 }, function (err, res) {
          res.should.equal(2);
          resolve();
        });
    }));
  it('#remote collection count', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      clientVdb.collection('dollhouse').count({ _id: 'echo' }, function (err, res) {
        res.should.equal(1);
        resolve();
      });
    }));
  it('#remote collection count with skip', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      clientVdb.collection('dollhouse').count({}, { skip: 1 }, function (err, res) {
        res.should.equal(1);
        resolve();
      });
    }));
  it('#remote collection count with limit', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      clientVdb.collection('dollhouse').count({}, { limit: 1 }, function (err, res) {
        res.should.equal(1);
        resolve();
      });
    }));
  it('#remote collection observe', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo' });
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      var cursor = clientVdb.collection('dollhouse').find({ _id: { $in: ['echo2', 'echo3'] } });
      cursor.observe({
        init: function (init) {
          init.length.should.equal(1);
        },
        added: function (a) {
          a._id.should.equal('echo3');
          resolve();
        }
      });
      remote.collection('dollhouse').insert({ _id: 'echo3' });
    }));
  it('#remote collection observe should call init again on reconnected', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      var cursor = clientVdb.collection('dollhouse').find({ _id: { $in: ['echo2', 'echo3'] } });
      var inits = 0;
      cursor.observe({
        init: function (init) {
          inits++;
          if (inits === 1) {
            init.length.should.equal(1);
            remote.collection('dollhouse').insert({ _id: 'echo3' });
            client.onClientReconnected();
          } else if (inits === 2) {
            init.length.should.equal(2);
            resolve();
          }
        }
      });
    }));
  it('#remote collection observe should continue to work on reconnected', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      var cursor = clientVdb.collection('dollhouse').find({ _id: { $in: ['echo2', 'echo3'] } });
      var inits = 0;
      cursor.observe({
        init: function (init) {
          inits++;
          init.length.should.equal(1);
          if (inits === 1) {
            client.onClientReconnected();
            remote.collection('dollhouse').insert({ _id: 'echo3' });
          } else {
            inits.should.equal(2); // max 2 inits - 1 reconnect
          }
        },
        added: function (item) {
          item._id.should.equal('echo3');
          remote.collection('dollhouse').save({ _id: 'echo3', updated: true });
        },
        changed: function (asis, tobe) {
          tobe.updated.should.equal(true);
          resolve();
        }
      });
    }));
  it.each(['remove', 'drop'])('replays the updated shared result after in-memory %s', async (mutation) => {
    const collection = remote.collection('dollhouse');
    const kept = { _id: 'kept' };
    const deleted = { _id: 'removed' };
    collection.insert([kept, deleted]);
    const peerSocket = new SocketMock();
    new ViewDbSocketServer(remote, peerSocket);
    const peerVdb = new ViewDb(new Store(new Client(peerSocket.socketClient)));
    const query = (db) => db.collection('dollhouse').find({}).sort({ _id: 1 });
    const standby = vi.fn();
    const removed = vi.fn();
    const replay = vi.fn();
    const standbyHandle = query(peerVdb).observe({ init: standby, removed });
    const replayHandle = query(clientVdb).observe({ init: replay });
    try {
      await vi.waitFor(() => {
        expect(standby).toHaveBeenCalledExactlyOnceWith([kept, deleted]);
        expect(replay).toHaveBeenCalledExactlyOnceWith([kept, deleted]);
      });
      if (mutation === 'remove') {
        await new Promise((resolve) => collection.remove({ _id: deleted._id }, resolve));
        await vi.waitFor(() => expect(removed).toHaveBeenCalledExactlyOnceWith(deleted, 1));
      } else {
        collection.drop();
        await vi.waitFor(() =>
          expect(removed.mock.calls).toEqual([
            [kept, 0],
            [deleted, 0]
          ])
        );
      }
      client.onClientReconnected();
      await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(2));
      expect(replay).toHaveBeenLastCalledWith(mutation === 'remove' ? [kept] : []);
      expect(remote._getObserverStats()).toMatchObject({ sharedObserverCount: 1, totalConsumerCount: 2 });
    } finally {
      standbyHandle.stop();
      replayHandle.stop();
    }
  });
  it('updates the shared snapshot for the committed prefix of a failed bulk insert', async () => {
    const collection = remote.collection('dollhouse');
    const existing = { _id: 'existing' };
    const inserted = { _id: 'inserted' };
    collection.insert(existing);
    const added = vi.fn();
    const init = vi.fn();
    const handle = clientVdb.collection('dollhouse').find({}).sort({ _id: 1 }).observe({ init, added });
    try {
      await vi.waitFor(() => expect(init).toHaveBeenCalledExactlyOnceWith([existing]));
      const failure = vi.fn();
      collection.insert([inserted, existing, { _id: 'unwritten' }], failure);
      expect(failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Unique constraint!' }));
      await vi.waitFor(() => expect(added).toHaveBeenCalledExactlyOnceWith(inserted, 1));
    } finally {
      handle.stop();
    }
  });
  it('#remote reconnected should work with hybrid', () =>
    new Promise((resolve, reject) => {
      remote.collection('dollhouse').insert({ _id: 'echo2' });
      var local = new ViewDb();
      var hybrid = new ViewDb(new HybridStore(local, clientStore, { throttleObserveRefresh: 0 }));
      var list = [];
      var changes = 0;
      hybrid.open().then(function () {
        var cursor = hybrid.collection('dollhouse').find({ _id: { $in: ['echo2'] } });
        cursor.observe({
          init: function (init) {
            list = init;
          },
          added: function (element, index) {
            list.splice(index, 1);
            remote.collection('dollhouse').save({ _id: 'echo2', changed: 1 });
            client.onClientReconnected();
          },
          changed: function (asis, tobe, index) {
            changes++;
            remote.collection('dollhouse').save({ _id: 'echo2', changed: 2 });
            list[index] = tobe;
            list.length.should.equal(1);
            if (changes === 2) {
              resolve();
            }
          }
        });
      });
    }));
});
