const { once } = require('node:events');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const ViewDb = require('viewdb');
const { Client, Hybrid, Server: ViewDbSocketServer, SocketClient } = require('../..');

const readyEvent = '/vdb/ready';
const requestEvent = '/vdb/request';

async function setup(t, timeoutMs = 2000, restoreContext = true, serverOptions) {
  const http = createServer();
  const server = new Server(http, serverOptions);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const socket = io(`http://127.0.0.1:${http.address().port}`, { autoConnect: false, reconnection: false, transports: ['websocket'] });
  const database = new ViewDb();
  database.collection('sailings').insert({ _id: 'sailing', held: false });
  const states = vi.fn();
  const transport = new SocketClient(socket, { readiness: { timeoutMs, onStateChange: states } });
  const remote = new ViewDb(new Client(transport));
  t.onTestFinished(async () => {
    transport.close();
    socket.disconnect();
    await server.close();
  });

  // Model the app restoring context on the same connection. The real server
  // must not see any ViewDB packet until the context packet is processed.
  if (restoreContext) socket.on('connect', () => socket.emit('contextSelected', 'yard'));
  async function connect() {
    const accepted = once(server, 'connection');
    const connected = once(socket, 'connect');
    socket.connect();
    const [peer] = await accepted;
    const requests = [];
    let context;
    peer.on('contextSelected', (value) => {
      context = value;
    });
    peer.on('barrier', (reply) => reply());
    peer.onAny((event, request) => {
      if (event === requestEvent) requests.push({ ...request, context });
    });
    await connected;
    return { peer, requests };
  }
  const barrier = () => socket.timeout(1000).emitWithAck('barrier');
  return { connect, barrier, socket, database, remote, states, transport };
}

it('holds reads and subscriptions until context is applied after handler installation', async (t) => {
  const { connect, barrier, socket, database, remote, states } = await setup(t, undefined, false);
  const { peer, requests } = await connect();
  const contextReady = new Promise((resolve) => peer.once('contextSelected', resolve));
  new ViewDbSocketServer(database, peer, undefined, undefined, undefined, undefined, contextReady);
  const result = vi.fn();
  const init = vi.fn();
  remote.collection('sailings').find({}).toArray(result);
  const observer = remote.collection('sailings').find({}).observe({ init });
  try {
    await barrier();
    expect(states).toHaveBeenLastCalledWith('waiting');
    expect(requests).toEqual([]);
    socket.emit('contextSelected', 'yard');
    await vi.waitFor(() => expect(init).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: false }]));
    expect(result).toHaveBeenCalledExactlyOnceWith(null, [{ _id: 'sailing', held: false }]);
    expect(requests.map(({ context }) => context)).toEqual(['yard', 'yard']);
  } finally {
    observer.stop();
  }
});

it('acknowledges replay and delivers a snapshot and live hold update after delayed decorator initialization', async (t) => {
  const { connect, barrier, socket, database, remote, states } = await setup(t);
  const sailing = () => remote.collection('sailings').find({ _id: 'sailing' });
  const first = await connect();
  const oldSnapshot = vi.fn();
  const oldChanges = vi.fn();
  const oldObserver = sailing().observe({ init: oldSnapshot, changed: oldChanges });
  const interruptedRead = vi.fn();
  let finishOldRead;
  new ViewDbSocketServer(database, first.peer, (_collection, query, done) => {
    if (query._id === 'old-read') finishOldRead = () => done(query);
    else done(query);
  });
  remote.collection('sailings').find({ _id: 'old-read' }).toArray(interruptedRead);
  await vi.waitFor(() => expect(oldSnapshot).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: false }]));
  expect(finishOldRead).toBeTypeOf('function');
  const disconnected = once(first.peer, 'disconnect');
  socket.disconnect();
  await disconnected;
  finishOldRead();
  await vi.waitFor(() => expect(interruptedRead).toHaveBeenCalledExactlyOnceWith(expect.any(Error)));
  expect(database._getObserverStats().totalConsumerCount).toBe(0);
  database.collection('sailings').save({ _id: 'sailing', held: true });

  const abandoned = await connect();
  const count = vi.fn();
  const find = vi.fn();
  const newSnapshot = vi.fn();
  const newChanges = vi.fn();
  const stoppedSnapshot = vi.fn();
  const stopped = sailing().observe({ init: stoppedSnapshot });
  stopped.stop();
  sailing().count(count);
  sailing().toArray(find);
  await barrier();
  expect(abandoned.requests).toEqual([]);
  expect(count).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalled();
  socket.disconnect();
  const replacement = await connect();
  const acknowledgments = [];
  socket.on('/vdb/response', ({ i, p }) => {
    if (p?.handle) acknowledgments.push({ i, handle: p.handle });
  });
  const { promise: decoratorReady, resolve: finishDecorator } = Promise.withResolvers();
  const handlerInstalled = decoratorReady.then((decorator) => new ViewDbSocketServer(database, replacement.peer, decorator));
  await barrier();
  expect(socket.connected).toBe(true);
  expect(states).toHaveBeenLastCalledWith('waiting');
  expect(replacement.requests).toEqual([]);
  expect(acknowledgments).toEqual([]);

  const collection = database.collection('sailings');
  const backingInit = Promise.withResolvers();
  const findSpy = vi.spyOn(collection, 'find');
  const getDocuments = collection._getDocuments.bind(collection);
  const readSpy = vi.spyOn(collection, '_getDocuments').mockImplementationOnce((query, done) => {
    getDocuments(query, (err, rows) => backingInit.resolve(() => done(err, rows)));
  });
  t.onTestFinished(() => {
    findSpy.mockRestore();
    readSpy.mockRestore();
  });
  finishDecorator((_collection, query, done) => done(query));
  await handlerInstalled;
  replacement.peer.emit(readyEvent); // Duplicate signal must not trigger replay.
  const finishInit = await backingInit.promise;
  await vi.waitFor(() => {
    expect(acknowledgments).toHaveLength(1);
    expect(count).toHaveBeenCalledExactlyOnceWith(null, 1);
    expect(find).toHaveBeenCalledExactlyOnceWith(null, [{ _id: 'sailing', held: true }]);
  });
  collection.save({ _id: 'sailing', held: false });
  const newObserver = sailing().observe({ init: newSnapshot, changed: newChanges });
  await vi.waitFor(() => expect(acknowledgments).toHaveLength(2));
  expect(newSnapshot).not.toHaveBeenCalled();
  finishInit();
  await vi.waitFor(() => {
    expect(oldSnapshot).toHaveBeenCalledTimes(2);
    expect(oldSnapshot).toHaveBeenLastCalledWith([{ _id: 'sailing', held: true }]);
    expect(newSnapshot).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: true }]);
  });
  // One backing observer, plus the queued find and count. Neither observer needs a second read.
  expect(findSpy).toHaveBeenCalledTimes(3);
  const registrations = replacement.requests.filter(({ p }) => p.observe);
  expect(registrations).toHaveLength(2);
  expect(new Set(registrations.map(({ p }) => p.id)).size).toBe(2);
  expect(acknowledgments).toEqual(registrations.map(({ i, p }) => ({ i, handle: p.id })));
  expect(replacement.requests).toHaveLength(4);
  expect(replacement.requests.map(({ context }) => context)).toEqual(['yard', 'yard', 'yard', 'yard']);
  expect(stoppedSnapshot).not.toHaveBeenCalled();
  expect(database._getObserverStats().totalConsumerCount).toBe(2);

  await vi.waitFor(() => {
    for (const changes of [oldChanges, newChanges]) {
      expect(changes).toHaveBeenCalledExactlyOnceWith({ _id: 'sailing', held: true }, { _id: 'sailing', held: false }, 0);
    }
  });
  collection.save({ _id: 'sailing', held: true });
  await vi.waitFor(() => {
    for (const changes of [oldChanges, newChanges]) {
      expect(changes).toHaveBeenCalledTimes(2);
      expect(changes).toHaveBeenLastCalledWith({ _id: 'sailing', held: false }, { _id: 'sailing', held: true }, 0);
    }
  });
  newObserver.stop();
  await barrier();
  expect(database._getObserverStats().totalConsumerCount).toBe(1);
  const finalDisconnect = once(replacement.peer, 'disconnect');
  socket.disconnect();
  await finalDisconnect;
  oldObserver.stop();
  expect(database._getObserverStats().totalConsumerCount).toBe(0);
  expect(database._getObserverStats().sharedObserverCount).toBe(0);
  expect(interruptedRead).toHaveBeenCalledTimes(1);
});

it('does not release requests when Socket.IO recovers an old readiness notification', async (t) => {
  const { connect, barrier, socket, database, remote, states } = await setup(t, undefined, false, { connectionStateRecovery: {} });
  const first = await connect();
  new ViewDbSocketServer(database, first.peer);
  const observerInit = vi.fn();
  const observer = remote.collection('sailings').find({}).observe({ init: observerInit });
  t.onTestFinished(() => observer.stop());
  await vi.waitFor(() => expect(observerInit).toHaveBeenCalledTimes(1));

  const clientDisconnected = once(socket, 'disconnect');
  const peerDisconnected = once(first.peer, 'disconnect');
  socket.io.engine.close();
  await Promise.all([clientDisconnected, peerDisconnected]);
  first.peer.emit(readyEvent);

  const recoveredNotification = once(socket, readyEvent);
  const replacement = await connect();
  expect(socket.recovered).toBe(true);
  await recoveredNotification;
  const read = vi.fn();
  remote.collection('sailings').find({}).toArray(read);
  await barrier();
  expect(replacement.requests).toEqual([]);
  expect(states).toHaveBeenLastCalledWith('waiting');

  const context = Promise.withResolvers();
  new ViewDbSocketServer(database, replacement.peer, undefined, undefined, undefined, undefined, context.promise);
  await barrier();
  expect(replacement.requests).toEqual([]);
  context.resolve();
  const rows = [{ _id: 'sailing', held: false }];
  await vi.waitFor(() => {
    expect(read).toHaveBeenCalledExactlyOnceWith(null, rows);
    expect(observerInit).toHaveBeenCalledTimes(2);
    expect(observerInit).toHaveBeenLastCalledWith(rows);
  });
  expect(replacement.requests).toHaveLength(2);
});

it('replays a sorted limited observer from the shared rows without querying again', async (t) => {
  const { connect, socket, database, remote } = await setup(t);
  const { peer } = await connect();
  new ViewDbSocketServer(database, peer);
  const otherSocket = io(socket.io.uri, { forceNew: true, reconnection: false, transports: ['websocket'] });
  t.onTestFinished(() => otherSocket.disconnect());
  const [otherPeer] = await once(peer.nsp, 'connection');
  new ViewDbSocketServer(database, otherPeer);
  const otherTransport = new SocketClient(otherSocket);
  const otherRemote = new ViewDb(new Client(otherTransport));
  const standbyInit = vi.fn();
  const standbyChanged = vi.fn();
  const query = (client) => client.collection('sailings').find({}).sort({ rank: 1 }).limit(2);
  const collection = database.collection('sailings');
  const initial = { _id: 'sailing', held: false, rank: 1 };
  const held = { ...initial, held: true, rank: 3 };
  const second = { _id: 'second', rank: 2 };
  collection.save([initial, second, { _id: 'outside', rank: 4 }]);
  query(otherRemote).observe({ init: standbyInit, changed: standbyChanged });
  await vi.waitFor(() => expect(standbyInit).toHaveBeenCalledExactlyOnceWith([initial, second]));

  const snapshot = vi.fn();
  const changed = vi.fn();
  const observer = query(remote).observe({ init: snapshot, changed });
  t.onTestFinished(() => observer.stop());
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalledExactlyOnceWith([initial, second]));
  const disconnected = once(peer, 'disconnect');
  socket.disconnect();
  await disconnected;
  collection.save(held);
  await vi.waitFor(() => expect(standbyChanged).toHaveBeenCalledExactlyOnceWith(initial, held, 1));

  const replacement = await connect();
  const findSpy = vi.spyOn(collection, 'find');
  t.onTestFinished(() => findSpy.mockRestore());
  new ViewDbSocketServer(database, replacement.peer);
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
  expect(snapshot).toHaveBeenLastCalledWith([second, held]);
  expect(findSpy).not.toHaveBeenCalled();
  expect(replacement.requests.filter(({ p }) => p.observe)).toHaveLength(1);
  expect(standbyInit).toHaveBeenCalledTimes(1);
  expect(database._getObserverStats()).toMatchObject({ sharedObserverCount: 1, totalConsumerCount: 2 });
  const released = { ...held, held: false };
  collection.save(released);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(held, released, 1));
  await vi.waitFor(() => expect(standbyChanged).toHaveBeenLastCalledWith(held, released, 1));
});

it('keeps observers with different server-decorated RegExp scopes separate', async (t) => {
  const { connect, barrier, socket, database, remote } = await setup(t);
  const { peer } = await connect();
  const collection = database.collection('sailings');
  const east = { _id: 'east-sailing', berth: 'east-1', held: false };
  const west = { _id: 'west-sailing', berth: 'west-1', held: false };
  collection.save([east, west]);

  const scope = (berth) => (_collection, query, done) => done({ ...query, berth: { $regex: berth } });
  new ViewDbSocketServer(database, peer, scope(/^east-/));
  const eastInit = vi.fn();
  const eastChanged = vi.fn();
  const eastObserver = remote.collection('sailings').find({}).observe({ init: eastInit, changed: eastChanged });
  t.onTestFinished(() => eastObserver.stop());
  await vi.waitFor(() => expect(eastInit).toHaveBeenCalledExactlyOnceWith([east]));

  const otherSocket = io(socket.io.uri, { forceNew: true, reconnection: false, transports: ['websocket'] });
  t.onTestFinished(() => otherSocket.disconnect());
  const [otherPeer] = await once(peer.nsp, 'connection');
  new ViewDbSocketServer(database, otherPeer, scope(/^west-/));
  const otherTransport = new SocketClient(otherSocket);
  t.onTestFinished(() => otherTransport.close());
  const legacy = new ViewDb(new Client(otherTransport));
  const westInit = vi.fn();
  const westChanged = vi.fn();
  legacy.collection('sailings').find({}).observe({ init: westInit, changed: westChanged });
  await vi.waitFor(() => expect(westInit).toHaveBeenCalledExactlyOnceWith([west]));
  expect(database._getObserverStats().perCollection.sailings).toMatchObject({ sharedObservers: 2, consumers: 2 });

  const eastHeld = { ...east, held: true };
  const westHeld = { ...west, held: true };
  collection.save([eastHeld, westHeld]);
  await vi.waitFor(() => {
    expect(eastChanged).toHaveBeenCalledExactlyOnceWith(east, eastHeld, 0);
    expect(westChanged).toHaveBeenCalledExactlyOnceWith(west, westHeld, 0);
  });

  eastObserver.stop();
  await barrier();
  expect(database._getObserverStats().perCollection.sailings).toMatchObject({ sharedObservers: 1, consumers: 1 });
  const disconnected = once(otherPeer, 'disconnect');
  otherSocket.disconnect();
  await disconnected;
  expect(database._getObserverStats()).toMatchObject({ sharedObserverCount: 0, totalConsumerCount: 0 });
});

it('cancels a legacy registration that was stopped while disconnected', async (t) => {
  const { connect, barrier, socket, database } = await setup(t);
  const { peer } = await connect();
  const legacyTransport = new SocketClient(socket);
  t.onTestFinished(() => legacyTransport.close());
  const legacy = new ViewDb(new Client(legacyTransport));
  const disconnected = once(peer, 'disconnect');
  socket.disconnect();
  await disconnected;

  const initial = vi.fn();
  const abandoned = legacy.collection('sailings').find({}).observe({ init: initial });
  abandoned.stop();
  const registering = [];
  peer.nsp.once('connection', (replacement) => {
    new ViewDbSocketServer(database, replacement, (_collection, query, done) => registering.push(() => done(query)));
  });
  await connect();
  await barrier();
  expect(registering).toHaveLength(1);
  registering[0]();
  await barrier();
  expect(database._getObserverStats()).toMatchObject({ sharedObserverCount: 0, totalConsumerCount: 0 });
  expect(initial).not.toHaveBeenCalled();
});

it('fails queued reads on readiness timeout and recovers active observers when the handler arrives late', async (t) => {
  const { connect, barrier, database, remote, states } = await setup(t, 250);
  const first = await connect();
  const sailing = () => remote.collection('sailings').find({ _id: 'sailing' });
  const snapshot = vi.fn();
  const observer = sailing().observe({ init: snapshot });
  const read = vi.fn();
  sailing().toArray(read);
  await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith('failed'));
  expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Timed out waiting for ViewDB readiness' }));
  expect(first.requests).toEqual([]);
  const readAfterTimeout = vi.fn();
  sailing().toArray(readAfterTimeout);
  await vi.waitFor(() => expect(readAfterTimeout).toHaveBeenCalledExactlyOnceWith(expect.any(Error)));
  new ViewDbSocketServer(database, first.peer);
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: false }]));
  expect(states.mock.calls.map(([state]) => state)).toEqual(['waiting', 'failed', 'ready']);
  expect(read).toHaveBeenCalledTimes(1);
  expect(first.requests).toHaveLength(1);
  expect(readAfterTimeout).toHaveBeenCalledTimes(1);
  observer.stop();
  await barrier();
  expect(database._getObserverStats().totalConsumerCount).toBe(0);
});

it('cancels a transport subscription that returns no stop handle', () => {
  const subscribe = vi.fn();
  const request = vi.fn();
  const remote = new ViewDb(new Client({ subscribe, request }));
  const handle = remote.collection('sailings').find({}).observe({ init: vi.fn() });
  const [{ id }] = subscribe.mock.calls[0];
  handle.stop();
  handle.stop();
  expect(request).toHaveBeenCalledExactlyOnceWith({ 'observe.stop': { h: id } });
});

it('does not deliver a closed client response to another client on the same socket', async (t) => {
  const { connect, barrier, socket, database } = await setup(t);
  const transport = new SocketClient(socket);
  const remote = new ViewDb(new Client(transport));
  const { peer } = await connect();
  const pending = new Map();
  new ViewDbSocketServer(database, peer, (_collection, query, done) => pending.set(query._id, () => done(query)));
  const obsolete = vi.fn();
  remote.collection('sailings').find({ _id: 'obsolete' }).toArray(obsolete);
  const observer = remote.collection('sailings').find({}).observe({ init: vi.fn() });
  await vi.waitFor(() => expect(pending.has('obsolete')).toBe(true));
  transport.close();
  observer.stop();
  await barrier();
  expect(database._getObserverStats().totalConsumerCount).toBe(0);
  const next = new SocketClient(socket, { readiness: {} });
  t.onTestFinished(() => next.close());
  const current = vi.fn();
  new Client(next).collection('sailings').find({ _id: 'sailing' }).toArray(current);
  await vi.waitFor(() => expect(pending.has('sailing')).toBe(true));
  pending.get('obsolete')();
  await barrier();
  expect(obsolete).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
  expect(current).not.toHaveBeenCalled();
  pending.get('sailing')();
  await vi.waitFor(() => expect(current).toHaveBeenCalledExactlyOnceWith(null, [{ _id: 'sailing', held: false }]));
});

it('never announces readiness when context restoration rejects', async (t) => {
  const { connect, barrier, database, remote, states } = await setup(t, 250);
  const { peer, requests } = await connect();
  const { promise, reject } = Promise.withResolvers();
  new ViewDbSocketServer(database, peer, undefined, undefined, undefined, undefined, promise);
  const read = vi.fn();
  remote.collection('sailings').find({}).toArray(read);
  reject(new Error('context rejected'));
  await barrier();
  await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'ViewDB context restoration failed' })));
  expect(states.mock.calls.map(([state]) => state)).toEqual(['waiting', 'failed']);
  expect(requests).toEqual([]);
});

it('returns queued hybrid reads without rewriting local edits and still caches normal reads', async (t) => {
  const { connect, database, remote } = await setup(t);
  const { peer } = await connect();
  const local = new ViewDb();
  const localSailings = local.collection('sailings');
  const saved = { _id: 'local', held: false };
  const edited = { ...saved, held: true };
  const serverRow = { _id: 'sailing', held: false };
  localSailings.insert(saved);
  const hybrid = new Hybrid(local, remote, { cacheQueries: true, localFirst: true });
  const read = vi.fn();
  hybrid.collection('sailings').find({}).toArray(read);
  await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(null, [saved]));
  localSailings.save(edited);

  new ViewDbSocketServer(database, peer);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const rows = (collection, filter = {}) =>
    new Promise((resolve, reject) => collection.find(filter).toArray((err, result) => (err ? reject(err) : resolve(result))));
  await expect(rows(localSailings)).resolves.toEqual([edited]);
  await expect(rows(local.collection('_cache'))).resolves.toEqual([]);

  const readyRead = vi.fn();
  hybrid.collection('sailings').find({ _id: 'sailing' }).toArray(readyRead);
  await vi.waitFor(() => expect(readyRead).toHaveBeenLastCalledWith(null, [serverRow]));
  await expect(rows(localSailings, { _id: 'sailing' })).resolves.toMatchObject([serverRow]);
  await expect(rows(local.collection('_cache'))).resolves.toMatchObject([{ resultSet: ['sailing'] }]);
});

it('does not cache a local fallback from an interrupted hybrid read', async (t) => {
  const { connect, socket, database, remote, states } = await setup(t);
  const { peer } = await connect();
  const queryStarted = Promise.withResolvers();
  new ViewDbSocketServer(database, peer, () => queryStarted.resolve());
  await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith('ready'));
  const local = new ViewDb();
  const localSailings = local.collection('sailings');
  const saved = { _id: 'local', held: false };
  const edited = { ...saved, held: true };
  localSailings.insert(saved);
  const hybrid = new Hybrid(local, remote, { cacheQueries: true, localFirst: true });
  const read = vi.fn();
  hybrid.collection('sailings').find({}).toArray(read);
  await queryStarted.promise;
  await vi.waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(null, [saved]));
  localSailings.save(edited);
  socket.disconnect();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const localResult = vi.fn();
  const cacheResult = vi.fn();
  localSailings.find({}).toArray(localResult);
  local.collection('_cache').find({}).toArray(cacheResult);
  await vi.waitFor(() => {
    expect(localResult).toHaveBeenCalledExactlyOnceWith(null, [edited]);
    expect(cacheResult).toHaveBeenCalledExactlyOnceWith(null, []);
  });
});

it('recovers readiness after late attachment and supports a client using legacy reconnect', async (t) => {
  const { connect, database, socket, barrier } = await setup(t);
  const { peer } = await connect();
  new ViewDbSocketServer(database, peer);
  await barrier();
  const legacySocket = io(socket.io.uri, { forceNew: true, reconnection: false, transports: ['websocket'] });
  t.onTestFinished(() => legacySocket.disconnect());
  const [legacyPeer] = await once(peer.nsp, 'connection');
  new ViewDbSocketServer(database, legacyPeer);
  const legacyTransport = new SocketClient(legacySocket);
  const legacy = new ViewDb(new Client(legacyTransport));
  const late = new SocketClient(socket, { readiness: {} });
  t.onTestFinished(() => late.close());
  const attached = new ViewDb(new Client(late));
  const read = (viewdb) =>
    new Promise((resolve, reject) => {
      viewdb
        .collection('sailings')
        .find({})
        .toArray((err, rows) => (err ? reject(err) : resolve(rows)));
    });
  await expect(Promise.all([read(attached), read(legacy)])).resolves.toEqual([[{ _id: 'sailing', held: false }], [{ _id: 'sailing', held: false }]]);

  const snapshot = vi.fn();
  const observer = legacy.collection('sailings').find({}).observe({ init: snapshot });
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: false }]));
  const disconnected = once(legacyPeer, 'disconnect');
  legacySocket.disconnect();
  await disconnected;
  database.collection('sailings').save({ _id: 'sailing', held: true });

  const reconnected = once(peer.nsp, 'connection');
  legacySocket.connect();
  const [replacement] = await reconnected;
  new ViewDbSocketServer(database, replacement);
  legacyTransport.onClientReconnected();
  await vi.waitFor(() => {
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenLastCalledWith([{ _id: 'sailing', held: true }]);
  });
  observer.stop();
  await vi.waitFor(() => expect(database._getObserverStats().totalConsumerCount).toBe(0));
});
