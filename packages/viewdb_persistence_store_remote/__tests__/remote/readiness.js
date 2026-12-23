const { once } = require('node:events');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const ViewDb = require('viewdb');
const { Client, Server: ViewDbSocketServer, SocketClient } = require('../..');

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

it.for(['resolved', 'rejected'])('gates legacy requests when context restoration is %s', async (outcome, t) => {
  const { connect, barrier, socket, database } = await setup(t, undefined, false);
  const { peer } = await connect();
  const transport = new SocketClient(socket);
  t.onTestFinished(() => transport.close());
  const collection = new Client(transport).collection('sailings');
  const legacyQuery = () => collection.find({});
  const context = Promise.withResolvers();
  const decorate = vi.fn((_collection, query, done) => done(query));
  new ViewDbSocketServer(database, peer, decorate, undefined, undefined, undefined, context.promise);

  const blockedRead = vi.fn();
  const blockedInit = vi.fn();
  legacyQuery().toArray(blockedRead);
  const blocked = legacyQuery().observe({ init: blockedInit });
  t.onTestFinished(() => blocked.stop());
  await barrier();
  expect(decorate).not.toHaveBeenCalled();

  const settled = once(socket, readyEvent);
  if (outcome === 'resolved') context.resolve();
  else context.reject(new Error('context rejected'));
  await settled;

  const read = vi.fn();
  const init = vi.fn();
  legacyQuery().toArray(read);
  const observer = legacyQuery().observe({ init });
  t.onTestFinished(() => observer.stop());
  await barrier();
  if (outcome === 'resolved') {
    const rows = [{ _id: 'sailing', held: false }];
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledExactlyOnceWith(null, rows);
      expect(init).toHaveBeenCalledExactlyOnceWith(rows);
    });
    expect(decorate).toHaveBeenCalledTimes(2);
    expect(database._getObserverStats().totalConsumerCount).toBe(1);
  } else {
    expect(decorate).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(init).not.toHaveBeenCalled();
    expect(database._getObserverStats().totalConsumerCount).toBe(0);
  }
  expect(blockedRead).not.toHaveBeenCalled();
  expect(blockedInit).not.toHaveBeenCalled();
});

it('fails a read when the connection ends before readiness and replays only the active subscription', async (t) => {
  const { connect, barrier, socket, database, remote, states } = await setup(t);
  const first = await connect();
  const context = Promise.withResolvers();
  new ViewDbSocketServer(database, first.peer, undefined, undefined, undefined, undefined, context.promise);
  const query = () => remote.collection('sailings').find({});
  const result = vi.fn();
  const init = vi.fn();
  query().toArray(result);
  const observer = query().observe({ init });
  t.onTestFinished(() => observer.stop());
  await barrier();
  expect(states).toHaveBeenLastCalledWith('waiting');
  expect(first.requests).toEqual([]);

  const disconnected = once(first.peer, 'disconnect');
  socket.disconnect();
  await disconnected;
  expect(result).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'ViewDB connection interrupted' }));
  context.resolve();

  const replacement = await connect();
  const updated = { _id: 'sailing', held: true };
  database.collection('sailings').save(updated);
  new ViewDbSocketServer(database, replacement.peer);
  await vi.waitFor(() => expect(init).toHaveBeenCalledExactlyOnceWith([updated]));
  expect(replacement.requests.map(({ p }) => p)).toEqual([expect.objectContaining({ observe: {} })]);
  expect(result).toHaveBeenCalledTimes(1);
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
