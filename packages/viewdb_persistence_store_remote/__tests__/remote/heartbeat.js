const { EventEmitter, once } = require('node:events');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const ViewDb = require('viewdb');
const { Client, Server: ViewDbSocketServer, SocketClient } = require('../..');

it('does not dispatch heartbeat-expired requests on a replacement connection', async (t) => {
  const http = createServer();
  const server = new Server(http);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const socket = io(`http://127.0.0.1:${http.address().port}`, { autoConnect: false, reconnection: false, transports: ['websocket'] });
  const states = new EventEmitter();
  const transport = new SocketClient(socket, { readiness: { onStateChange: (state) => states.emit(state) } });
  t.onTestFinished(async () => {
    transport.close();
    socket.disconnect();
    await server.close();
  });

  const database = new ViewDb();
  const sailing = { _id: 'sailing' };
  database.collection('sailings').insert(sailing);
  const remote = new ViewDb(new Client(transport));
  const query = () => remote.collection('sailings').find({});

  async function connect() {
    const accepted = once(server, 'connection');
    const connected = once(socket, 'connect');
    socket.connect();
    const [peer] = await accepted;
    const appMessages = [];
    peer.on('app message', (value) => appMessages.push(value));
    peer.on('barrier', (reply) => reply());
    await connected;
    return { peer, appMessages };
  }

  const first = await connect();
  const ready = once(states, 'ready');
  new ViewDbSocketServer(database, first.peer);
  await ready;
  const { generation } = await socket.timeout(1000).emitWithAck('/vdb/ready/request');

  const stoppedSnapshot = vi.fn();
  const snapshot = vi.fn();
  const read = vi.fn();
  const disconnected = once(socket, 'disconnect');
  // Simulate a suspended event loop: the wall clock passed the heartbeat
  // deadline, but Socket.IO hasn't processed the disconnect yet.
  const future = Date.now() + 120_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(future);
  try {
    query().observe({ init: stoppedSnapshot }).stop();
    query().observe({ init: snapshot });
    query().toArray(read);
    transport.request({ collection: 'sailings', count: {} });
    socket.emit('app message', 'preserve me');
  } finally {
    clock.mockRestore();
  }
  const [reason] = await disconnected;
  expect(reason).toBe('ping timeout');

  const handled = vi.fn((_collection, query, done) => done(query));
  const context = Promise.withResolvers();
  server.once('connection', (peer) => new ViewDbSocketServer(database, peer, handled, undefined, undefined, undefined, context.promise));
  const replacement = await connect();
  await socket.timeout(1000).emitWithAck('barrier');
  expect(handled).not.toHaveBeenCalled();
  expect(replacement.appMessages).toEqual(['preserve me']);
  expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'ViewDB connection interrupted' }));
  expect(snapshot).not.toHaveBeenCalled();

  context.resolve();
  await vi.waitFor(() => expect(snapshot).toHaveBeenCalledExactlyOnceWith([sailing]));
  await socket.timeout(1000).emitWithAck('barrier');
  socket.emit('/vdb/request', { i: 1, generation, p: { collection: 'sailings', find: { _id: 'obsolete' } } });
  await socket.timeout(1000).emitWithAck('barrier');
  expect(handled).toHaveBeenCalledExactlyOnceWith('sailings', {}, expect.any(Function));
  expect(stoppedSnapshot).not.toHaveBeenCalled();
});
