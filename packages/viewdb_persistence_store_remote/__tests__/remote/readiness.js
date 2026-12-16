const { once } = require('node:events');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const ViewDb = require('viewdb');
const { Client, Hybrid, Server: ViewDbSocketServer, SocketClient } = require('../..');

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
  return { connect, barrier, socket, database, remote, states, transport };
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

it('replays from a fresh backing observer without disturbing a connected peer', async (t) => {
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
  otherRemote.collection('sailings').find({}).observe({ init: standbyInit, changed: standbyChanged });
  const initial = { _id: 'sailing', held: false };
  const held = { ...initial, held: true };
  await vi.waitFor(() => expect(standbyInit).toHaveBeenCalledExactlyOnceWith([initial]));

  const snapshot = vi.fn();
  const changed = vi.fn();
  const observer = remote.collection('sailings').find({}).observe({ init: snapshot, changed });
  t.onTestFinished(() => observer.stop());
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalledExactlyOnceWith([initial]));
  const disconnected = once(peer, 'disconnect');
  socket.disconnect();
  await disconnected;
  const collection = database.collection('sailings');
  collection.save(held);
  await vi.waitFor(() => expect(standbyChanged).toHaveBeenCalledExactlyOnceWith(initial, held, 0));

  const read = vi.spyOn(collection, '_getDocuments');
  const replacement = await connect();
  new ViewDbSocketServer(database, replacement.peer);
  await vi.waitFor(() => expect(snapshot).toHaveBeenLastCalledWith([held]));
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(1);
  expect(replacement.requests.filter(({ p }) => p.observe)).toHaveLength(1);
  expect(standbyInit).toHaveBeenCalledTimes(1);
  expect(database._getObserverStats()).toMatchObject({ sharedObserverCount: 2, totalConsumerCount: 2 });
  collection.save(initial);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(held, initial, 0));
  await vi.waitFor(() => expect(standbyChanged).toHaveBeenLastCalledWith(held, initial, 0));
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

it('does not cache a local fallback after a readiness timeout or overwrite a newer local write', async (t) => {
  const { connect, database, remote, states } = await setup(t, 250);
  const local = new ViewDb();
  const localRows = local.collection('sailings');
  const old = { _id: 'local', held: false };
  const updated = { ...old, held: true };
  localRows.save(old);
  const hybrid = new Hybrid(local, remote, { cacheQueries: true, localFirst: false });
  const read = (collection) => new Promise((resolve, reject) => collection.find({}).toArray((err, rows) => (err ? reject(err) : resolve(rows))));
  const { peer } = await connect();
  const pending = read(hybrid.collection('sailings'));
  await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith('waiting'));
  await new Promise((resolve) => setImmediate(resolve));
  localRows.save(updated);
  await pending;
  expect(states).toHaveBeenLastCalledWith('failed');
  expect(await read(localRows)).toEqual([updated]);
  new ViewDbSocketServer(database, peer);
  await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith('ready'));
  expect(await read(hybrid.collection('sailings'))).toEqual(
    expect.arrayContaining([expect.objectContaining(updated), expect.objectContaining({ _id: 'sailing', held: false })])
  );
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

it('keeps the original queued query and does not write its result over a local edit outside that query', async (t) => {
  const { connect, barrier, socket, database, remote } = await setup(t);
  const local = new ViewDb();
  const rows = local.collection('sailings');
  rows.insert([
    { _id: 'sailing', held: false },
    { _id: 'original', held: false }
  ]);
  const hybrid = new Hybrid(local, remote, { cacheQueries: true, localFirst: false });
  const collection = hybrid.collection('sailings');
  const cursor = collection.find({ held: false });
  const read = (source) => new Promise((resolve, reject) => source.toArray((err, result) => (err ? reject(err) : resolve(result))));
  const { peer } = await connect();
  const pending = read(cursor);
  await barrier();
  rows.save({ _id: 'sailing', held: true });
  cursor.updateQuery({ held: true });
  new ViewDbSocketServer(database, peer);
  const result = await pending;
  expect(result).toEqual(
    expect.arrayContaining([
      { _id: 'original', held: false },
      { _id: 'sailing', held: false }
    ])
  );
  expect(await read(rows.find({ _id: 'sailing' }))).toEqual([{ _id: 'sailing', held: true }]);
  socket.disconnect();
  expect(await read(collection.find({ held: false }))).toEqual(result);
});

it('caches a successful queued read without overwriting an intervening local write', async (t) => {
  const { connect, barrier, socket, database, remote } = await setup(t);
  const local = new ViewDb();
  const rows = local.collection('sailings');
  rows.save({ _id: 'local', held: false });
  const hybrid = new Hybrid(local, remote, { cacheQueries: true, localFirst: false });
  const read = () =>
    new Promise((resolve, reject) =>
      hybrid
        .collection('sailings')
        .find({})
        .toArray((err, result) => (err ? reject(err) : resolve(result)))
    );
  const { peer } = await connect();
  const pending = read();
  await barrier();
  rows.save({ _id: 'local', held: true });
  rows.insert({ _id: 'intervening', held: true });
  new ViewDbSocketServer(database, peer);
  const expected = expect.arrayContaining([expect.objectContaining({ _id: 'local', held: true }), expect.objectContaining({ _id: 'sailing' })]);
  expect(await pending).toEqual(expected);
  socket.disconnect();
  const offline = await read();
  expect(offline).toEqual(expected);
  expect(offline.find(({ _id }) => _id === 'intervening')).toEqual({ _id: 'intervening', held: true });
});

it('refreshes an online-only hybrid observer without materializing live snapshots in the read cache', async (t) => {
  const { connect, barrier, socket, database, remote } = await setup(t);
  const local = new ViewDb();
  const cached = { _id: 'sailing', held: false, version: 2 };
  local.collection('sailings').save(cached);
  const hybrid = new Hybrid(local, remote, { cacheQueries: true, throttleObserveRefresh: 0 });
  const { peer } = await connect();
  new ViewDbSocketServer(database, peer);
  const initial = vi.fn();
  const changed = vi.fn();
  const observer = hybrid.collection('sailings').find({}).observe({ init: initial, changed });
  t.onTestFinished(() => observer.stop());
  await vi.waitFor(() => expect(initial).toHaveBeenCalledExactlyOnceWith([{ _id: 'sailing', held: false }]));
  const disconnected = once(peer, 'disconnect');
  socket.disconnect();
  await disconnected;
  database.collection('sailings').save({ _id: 'sailing', held: true });

  const replacement = await connect();
  await barrier();
  expect(replacement.requests).toEqual([]);
  new ViewDbSocketServer(database, replacement.peer);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith({ _id: 'sailing', held: false }, { _id: 'sailing', held: true }, 0));
  expect(
    await new Promise((resolve) =>
      local
        .collection('sailings')
        .find({})
        .toArray((_err, rows) => resolve(rows))
    )
  ).toEqual([cached]);
});

it('does not deliver a closed client response to another client on the same socket', async (t) => {
  const { connect, barrier, socket, database, remote, transport } = await setup(t);
  const { peer } = await connect();
  const pending = new Map();
  new ViewDbSocketServer(database, peer, (_collection, query, done) => pending.set(query._id, () => done(query)));
  const obsolete = vi.fn();
  remote.collection('sailings').find({ _id: 'obsolete' }).toArray(obsolete);
  await vi.waitFor(() => expect(pending.has('obsolete')).toBe(true));
  transport.close();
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
  // Model stores that initialize synchronously, before the server acknowledges the handle.
  const collection = database.collection('sailings');
  vi.spyOn(collection, '_getDocuments').mockImplementation((_query, done) => done(null, collection._documents.slice()));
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
