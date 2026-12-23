# viewdb_persistence_store_remote

## Reconnect readiness

Opt in with `new SocketClient(socket, { readiness: {} })` after deploying a compatible server. ViewDB waits for the server to acknowledge readiness on the current connection before sending queued work. If that connection ends, outstanding one-shot requests fail; active subscriptions replay once the next connection is ready.

When `ViewDbSocketServer` receives a `contextReady` promise, it dispatches no requests until the promise resolves. Legacy clients must wait for the application's context-ready signal before sending or replaying requests; packets sent before context is ready are not queued by the server.

## Hybrid cursor counts

`hybrid.collection('items').find(query).count(callback)` counts matching remote documents even when the local query cache is empty. Cursor `.skip(n)` and `.limit(n)` apply to the count. With the remote client cursor, pass `{ skip, limit }` as the first argument to `count(options, callback)` to set bounds when the cursor has none; cursor bounds take precedence over count options. Explicit count bounds bypass cached results. A plain ViewDb remote cursor accepts only `count(callback)`, so use cursor `.skip()` and `.limit()` to bound its count.
