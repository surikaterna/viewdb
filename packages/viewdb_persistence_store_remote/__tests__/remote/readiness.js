const { once } = require('node:events');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const ViewDb = require('viewdb');
const HybridObserver = require('../../dist/hybrid/observe');
const { Client, Server: ViewDbSocketServer, SocketClient } = require('../..');

const readyEvent = '/vdb/ready';
const requestEvent = '/vdb/request';

async function setup(t, timeoutMs = 2000) {
  const http = createServer();
  const server = new Server(http);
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
  socket.on('connect', () => socket.emit('contextSelected', 'yard'));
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
  return { connect, barrier, socket, database, remote, states };
}

it('replays old observers and releases queued reads and new observers once when the replacement server is ready', async (t) => {
  const { connect, barrier, socket, database, remote } = await setup(t);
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
  const newObserver = sailing().observe({ init: newSnapshot });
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
  await barrier();
  expect(replacement.requests).toEqual([]);

  new ViewDbSocketServer(database, replacement.peer);
  replacement.peer.emit(readyEvent); // Duplicate signal must not trigger replay.
  await vi.waitFor(() => {
    expect(oldSnapshot).toHaveBeenCalledTimes(2);
    expect(oldSnapshot).toHaveBeenLastCalledWith([{ _id: 'sailing', held: true }]);
    expect(newSnapshot).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: true }]);
    expect(count).toHaveBeenCalledExactlyOnceWith(null, 1);
    expect(find).toHaveBeenCalledExactlyOnceWith(null, [{ _id: 'sailing', held: true }]);
  });
  const registrations = replacement.requests.filter(({ p }) => p.observe);
  expect(registrations).toHaveLength(2);
  expect(new Set(registrations.map(({ p }) => p.id)).size).toBe(2);
  expect(replacement.requests).toHaveLength(4);
  expect(replacement.requests.map(({ context }) => context)).toEqual(['yard', 'yard', 'yard', 'yard']);
  expect(stoppedSnapshot).not.toHaveBeenCalled();
  expect(database._getObserverStats().totalConsumerCount).toBe(2);

  database.collection('sailings').save({ _id: 'sailing', held: false });
  await vi.waitFor(() => expect(oldChanges).toHaveBeenCalledExactlyOnceWith({ _id: 'sailing', held: true }, { _id: 'sailing', held: false }, 0));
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

it('fails queued reads on readiness timeout and recovers active observers on a fresh connection', async (t) => {
  const { connect, barrier, socket, database, remote, states } = await setup(t, 250);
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
  await barrier();
  expect(snapshot).not.toHaveBeenCalled();
  expect(first.requests).toEqual([]);

  socket.disconnect();
  const replacement = await connect();
  new ViewDbSocketServer(database, replacement.peer);
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: false }]));
  expect(states.mock.calls.map(([state]) => state)).toEqual(['waiting', 'failed', 'disconnected', 'waiting', 'ready']);
  expect(read).toHaveBeenCalledTimes(1);
  expect(replacement.requests).toHaveLength(1);
  expect(readAfterTimeout).toHaveBeenCalledTimes(1);
  observer.stop();
  await barrier();
  expect(database._getObserverStats().totalConsumerCount).toBe(0);
});

it('retries one failed shared initial read for all waiting observers', async (t) => {
  const { connect, barrier, database, remote } = await setup(t);
  const { peer } = await connect();
  new ViewDbSocketServer(database, peer);
  const collection = database.collection('sailings');
  const originalRead = collection._getDocuments.bind(collection);
  let finishInitial;
  let finishRetry;
  const reads = vi.spyOn(collection, '_getDocuments').mockImplementation((query, done) => {
    if (!finishInitial) finishInitial = done;
    else finishRetry = () => originalRead(query, done);
  });
  const snapshots = Array.from({ length: 4 }, () => vi.fn());
  const subscribe = (init) => {
    const handle = remote.collection('sailings').find({}).observe({ init });
    t.onTestFinished(() => handle.stop());
  };
  subscribe(snapshots[0]);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
  subscribe(snapshots[1]);
  await barrier();
  expect(reads).toHaveBeenCalledTimes(1);
  finishInitial(new Error('initial database read interrupted'));
  subscribe(snapshots[2]);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  subscribe(snapshots[3]);
  await barrier();
  expect(reads).toHaveBeenCalledTimes(2);
  finishRetry();
  await vi.waitFor(() => {
    for (const snapshot of snapshots) expect(snapshot).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: false }]);
  });
});

it('reconciles cached rows with the current snapshot and does not subscribe after stopping during cache lookup', async (t) => {
  const { connect, barrier, socket, database, remote } = await setup(t);
  const sailing = () => remote.collection('sailings').find({});
  const local = new ViewDb();
  const options = { throttleObserveRefresh: 0, cacheLifeTime: 2 };
  const cached = { _id: 'sailing', held: true };
  const snapshot = vi.fn();
  const changed = vi.fn();
  const removed = vi.fn();
  const observe = (callbacks) => new HybridObserver(local.collection('sailings').find({}), sailing(), options, callbacks);
  const observer = observe({
    init: snapshot,
    changed,
    removed,
    cacheCallback: () => {},
    getCache: (done) => done(null, [cached])
  });
  t.onTestFinished(() => observer.stop());
  expect(snapshot).toHaveBeenCalledExactlyOnceWith([cached]);

  let finishCache;
  const cancelled = observe({
    cacheCallback: () => {},
    getCache: (done) => {
      finishCache = done;
    }
  });
  cancelled.stop();
  finishCache(null, [cached]);

  const first = await connect();
  new ViewDbSocketServer(database, first.peer);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(cached, { _id: 'sailing', held: false }, 0));
  expect(first.requests.filter(({ p }) => p.observe)).toHaveLength(1);
  const disconnected = once(first.peer, 'disconnect');
  socket.disconnect();
  await disconnected;
  await new Promise((resolve, reject) => database.collection('sailings').remove({ _id: 'sailing' }, {}, (err) => (err ? reject(err) : resolve())));

  const replacement = await connect();
  new ViewDbSocketServer(database, replacement.peer);
  await vi.waitFor(() => expect(removed).toHaveBeenCalledExactlyOnceWith({ _id: 'sailing', held: false }, 0));
  observer.stop();
  await barrier();
  expect(database._getObserverStats().totalConsumerCount).toBe(0);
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
