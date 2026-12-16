import _ = require('lodash');
import { Logger } from 'slf';
import { VdbSocket } from '../types';

var LOG = Logger.getLogger('viewdb:remote:server');

function sendChange(socket: VdbSocket, change: any, request: any): void {
  socket.emit('/vdb/response', {
    i: request.i,
    p: {
      changes: [change]
    }
  });
}

interface ConsumerCallbacks {
  request: any;
  socket: VdbSocket;
  events: { i?: boolean; a?: boolean; r?: boolean; c?: boolean; m?: boolean };
  ready: boolean;
  snapshotRetry?: ReturnType<typeof setTimeout>;
  startSnapshot?: () => void;
}

interface SharedObserver {
  handle: { stop: () => void; getStats?: () => { evalCount: number; matchCount: number; rawChangedCount: number; emittedChangedCount: number } } | null;
  consumers: Map<string, ConsumerCallbacks>;
  initialized: boolean;
  revision: number;
}

interface ObserveRegistration {
  i: number;
  key: string | null;
  consumerId: string | null;
  token: number;
}

function observeKey(collection: string, query: any, sort?: any, limit?: any, skip?: any, project?: any): string {
  return JSON.stringify({ collection, query, sort, limit, skip, project });
}

function getSharedRegistry(viewdb: any): Map<string, SharedObserver> {
  if (!viewdb._vdbSharedObservers) {
    viewdb._vdbSharedObservers = new Map<string, SharedObserver>();
    viewdb._getObserverStats = function () {
      return getObserverStats(viewdb);
    };
  }
  return viewdb._vdbSharedObservers;
}

interface ObserverStats {
  sharedObserverCount: number;
  totalConsumerCount: number;
  perCollection: Record<
    string,
    {
      sharedObservers: number;
      consumers: number;
      evalCount: number;
      matchCount: number;
      missCount: number;
      rawChangedCount: number;
      emittedChangedCount: number;
    }
  >;
}

function getObserverStats(viewdb: any): ObserverStats {
  var registry = getSharedRegistry(viewdb);
  var stats: ObserverStats = {
    sharedObserverCount: registry.size,
    totalConsumerCount: 0,
    perCollection: {}
  };

  registry.forEach(function (shared, key) {
    var parsed = JSON.parse(key);
    var collection = parsed.collection;
    var consumerCount = shared.consumers.size;
    stats.totalConsumerCount += consumerCount;

    if (!stats.perCollection[collection]) {
      stats.perCollection[collection] = {
        sharedObservers: 0,
        consumers: 0,
        evalCount: 0,
        matchCount: 0,
        missCount: 0,
        rawChangedCount: 0,
        emittedChangedCount: 0
      };
    }

    var colStats = stats.perCollection[collection];
    colStats.sharedObservers++;
    colStats.consumers += consumerCount;

    // Access observer stats if available
    if (shared.handle && shared.handle.getStats) {
      var observerStats = shared.handle.getStats();
      colStats.evalCount += observerStats.evalCount;
      colStats.matchCount += observerStats.matchCount;
      colStats.missCount += observerStats.evalCount - observerStats.matchCount;
      colStats.rawChangedCount += observerStats.rawChangedCount;
      colStats.emittedChangedCount += observerStats.emittedChangedCount;
    }
  });

  return stats;
}

function removeConsumer(registry: Map<string, SharedObserver>, key: string, consumerId: string): void {
  var shared = registry.get(key);
  if (!shared) return;
  clearTimeout(shared.consumers.get(consumerId)?.snapshotRetry);
  shared.consumers.delete(consumerId);
  if (shared.consumers.size === 0) {
    if (shared.handle) {
      shared.handle.stop();
    }
    registry.delete(key);
  }
}

function stopRegisteredObserver(registry: Map<string, SharedObserver>, observer: ObserveRegistration): void {
  if (observer.key && observer.consumerId) {
    removeConsumer(registry, observer.key, observer.consumerId);
  }
}

class ViewDbSocketServer {
  constructor(viewdb: any, socket: VdbSocket, queryDecorator?: any, globalLimit?: number, readPreference?: any, batchMs?: number) {
    var _observers: Record<string, ObserveRegistration> = {};
    var _queryDecorator: any;
    var _socketId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    var _batchMs = batchMs || 0;
    var _disconnected = false;
    var _cancelledObserves = new Set<string>();
    var _observeRegistrationSeq = 0;

    if (!queryDecorator) {
      _queryDecorator = function (_col: any, q: any, cb: any) {
        cb(q);
      };
    } else {
      _queryDecorator = queryDecorator;
    }

    var registry = getSharedRegistry(viewdb);

    socket.on('disconnect', function () {
      _disconnected = true;
      _.forOwn(_observers, function (observer: any, observeId: string) {
        stopRegisteredObserver(registry, observer);
        delete _observers[observeId];
      });
    });

    socket.on('/vdb/request', function (request: any) {
      if (request.p.find) {
        _queryDecorator(request.p.collection, request.p.find, function (decoratedQuery: any) {
          var cursor = viewdb.collection(request.p.collection).find(decoratedQuery);
          if (readPreference && cursor.setReadPreference) {
            cursor.setReadPreference(readPreference);
          }
          if (request.p.sort) {
            cursor.sort(request.p.sort);
          }
          if (_.isNumber(request.p.limit)) {
            cursor.limit(request.p.limit);
          } else if (globalLimit && _.isNumber(globalLimit)) {
            cursor.limit(globalLimit);
          }
          if (_.isNumber(request.p.skip)) {
            cursor.skip(request.p.skip);
          }
          if (request.p.project) {
            if (cursor.project) {
              cursor.project(request.p.project);
            } else {
              console.log('warn: no support for project on cursor');
            }
          }
          cursor.toArray(function (err: Error | null, result: any) {
            if (err) {
              console.log(err);
            } else {
              socket.emit('/vdb/response', {
                i: request.i,
                p: result
              });
            }
          });
        });
      } else if (request.p.count) {
        _queryDecorator(request.p.collection, request.p.count, function (decoratedQuery: any) {
          var cursor = viewdb.collection(request.p.collection).find(decoratedQuery);
          if (readPreference && cursor.setReadPreference) {
            cursor.setReadPreference(readPreference);
          }
          if (_.isNumber(request.p.limit)) {
            cursor.limit(request.p.limit);
          }
          if (_.isNumber(request.p.skip)) {
            cursor.skip(request.p.skip);
          }
          cursor.count(function (err: Error | null, result: any) {
            if (err) {
              console.log(err);
            } else {
              socket.emit('/vdb/response', {
                i: request.i,
                p: result
              });
            }
            cursor.close(function (_err: Error | null) {});
          });
        });
      } else if (request.p.observe) {
        var observeId = request.p.id;
        var existingObserver = _observers[observeId];
        if (existingObserver) {
          LOG.warn('Duplicate observe id replaced %j', {
            observeId: observeId,
            query: request.p.observe,
            requestIndex: request.i,
            socketId: _socketId
          });
          stopRegisteredObserver(registry, existingObserver);
        }
        var registrationToken = ++_observeRegistrationSeq;
        _observers[observeId] = {
          i: request.i,
          key: null,
          consumerId: null,
          token: registrationToken
        };
        _queryDecorator(request.p.collection, request.p.observe, function (decoratedQuery: any) {
          var pendingObserver = _observers[observeId];
          if (_disconnected || !pendingObserver || pendingObserver.token !== registrationToken || _cancelledObserves.has(observeId)) {
            _cancelledObserves.delete(observeId);
            if (pendingObserver && pendingObserver.token === registrationToken) {
              delete _observers[observeId];
            }
            return;
          }
          var effectiveLimit = _.isNumber(request.p.limit) ? request.p.limit : globalLimit && _.isNumber(globalLimit) ? globalLimit : undefined;

          var key = observeKey(request.p.collection, decoratedQuery, request.p.sort, effectiveLimit, request.p.skip, request.p.project);

          var consumerId = _socketId + ':' + observeId;
          var events = request.p.events || { i: true, a: true, r: true, c: true, m: true };

          var consumer: ConsumerCallbacks = {
            request: request,
            socket: socket,
            events: events,
            ready: false
          };

          const createCursor = () => {
            const cursor = viewdb.collection(request.p.collection).find(decoratedQuery);
            if (readPreference && cursor.setReadPreference) {
              cursor.setReadPreference(readPreference);
            }
            if (request.p.sort) {
              cursor.sort(request.p.sort);
            }
            if (effectiveLimit !== undefined) {
              cursor.limit(effectiveLimit);
            }
            if (_.isNumber(request.p.skip)) {
              cursor.skip(request.p.skip);
            }
            if (request.p.project && cursor.project) {
              cursor.project(request.p.project);
            }
            return cursor;
          };

          const shared = registry.get(key);
          if (shared) {
            shared.consumers.set(consumerId, consumer);
            consumer.ready = !events.i;
          } else {
            const newShared: SharedObserver = {
              handle: null,
              consumers: new Map([[consumerId, consumer]]),
              initialized: false,
              revision: 0
            };
            registry.set(key, newShared);
            const cursor = createCursor();
            var observeOptions: any = {
              init: function (result: any) {
                newShared.initialized = true;
                if (newShared.consumers.get(consumerId) === consumer && !consumer.ready) {
                  consumer.ready = true;
                  if (events.i) sendChange(socket, { i: { r: result } }, request);
                }
                // Read after initialization has returned (the backing store may still be attaching its listener).
                queueMicrotask(() => {
                  newShared.consumers.forEach((entry) => {
                    const start = entry.startSnapshot;
                    entry.startSnapshot = undefined;
                    start?.();
                  });
                });
              },
              added: function (e: any, index: number) {
                newShared.revision++;
                newShared.consumers.forEach(function (entry) {
                  if (entry.ready && entry.events.a) {
                    sendChange(entry.socket, { a: { e: e, i: index } }, entry.request);
                  }
                });
              },
              removed: function (e: any, index: number) {
                newShared.revision++;
                newShared.consumers.forEach(function (entry) {
                  if (entry.ready && entry.events.r) {
                    sendChange(entry.socket, { r: { e: e, i: index } }, entry.request);
                  }
                });
              },
              changed: function (asis: any, tobe: any, index: number) {
                newShared.revision++;
                newShared.consumers.forEach(function (entry) {
                  if (entry.ready && entry.events.c) {
                    sendChange(entry.socket, { c: { o: asis, n: tobe, i: index } }, entry.request);
                  }
                });
              },
              moved: function (e: any, oldIndex: number, newIndex: number) {
                newShared.revision++;
                newShared.consumers.forEach(function (entry) {
                  if (entry.ready && entry.events.m) {
                    sendChange(entry.socket, { m: { e: e, o: oldIndex, n: newIndex } }, entry.request);
                  }
                });
              },
              oplog: true,
              batchMs: _batchMs
            };

            var observeHandle = cursor.observe(observeOptions);
            if (_disconnected || !_observers[observeId] || _observers[observeId].token !== registrationToken) {
              observeHandle.stop();
              registry.delete(key);
              cursor.close(function (_err: Error | null) {});
              return;
            }
            newShared.handle = observeHandle;
            cursor.close(function (_err: Error | null) {});
          }

          _observers[observeId] = {
            i: request.i,
            key: key,
            consumerId: consumerId,
            token: registrationToken
          };
          socket.emit('/vdb/response', {
            i: request.i,
            p: {
              handle: observeId
            }
          });
          if (shared && events.i) {
            const needsSnapshot = () => !consumer.ready && shared.consumers.get(consumerId) === consumer;
            const readSnapshot = (retryDelay: number) => {
              if (!needsSnapshot()) return;
              const cursor = createCursor();
              const revision = shared.revision;
              cursor.toArray((err: Error | null, result: any) => {
                cursor.close(() => {});
                if (!needsSnapshot()) return;
                if (err || shared.revision !== revision) {
                  // A delta during the read may not be reflected in the snapshot. Read again before enabling delivery.
                  consumer.snapshotRetry = setTimeout(() => readSnapshot(Math.min(retryDelay * 2, 5000)), retryDelay);
                  return;
                }
                consumer.ready = true;
                sendChange(socket, { i: { r: result } }, request);
              });
            };
            if (shared.initialized) readSnapshot(100);
            else consumer.startSnapshot = () => readSnapshot(100);
          }
        });
      } else if (request.p['observe.stop']) {
        var handle = request.p['observe.stop'].h;
        if (handle) {
          if (_observers[handle]) {
            var obs = _observers[handle];
            stopRegisteredObserver(registry, obs);
            delete _observers[handle];
          } else {
            _cancelledObserves.add(handle);
          }
        } else {
          console.log('Observe stopped failed: ' + request.p['observe.stop'].h);
        }
      } else {
        throw new Error('Unknown request from client: ' + _.keys(request) + ' || ' + JSON.stringify(request.p));
      }
    });

    // This server is constructed only after the authorized query handler is installed.
    const ready = () => socket.emit('/vdb/ready');
    socket.on('/vdb/ready/request', ready);
    ready();
  }
}

export = ViewDbSocketServer;
