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
}

interface SharedObserver {
  handle: { stop: () => void; getStats?: () => { evalCount: number; matchCount: number; rawChangedCount: number; emittedChangedCount: number } } | null;
  consumers: Map<string, ConsumerCallbacks>;
  rows: any[] | null;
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

          const consumer: ConsumerCallbacks = { request, socket, events };
          const shared = registry.get(key);
          if (shared) {
            shared.consumers.set(consumerId, consumer);
          } else {
            const newShared: SharedObserver = { handle: null, consumers: new Map([[consumerId, consumer]]), rows: null };
            registry.set(key, newShared);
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

            const broadcast = (event: keyof ConsumerCallbacks['events'], delta: any) => {
              newShared.consumers.forEach((entry) => {
                if (entry.events[event]) sendChange(entry.socket, delta, entry.request);
              });
            };
            const observeOptions = {
              init(result: any[]) {
                // Keep the same ordered baseline used by the live deltas, not an independent database read.
                newShared.rows = result.slice();
                broadcast('i', { i: { r: result } });
              },
              added(e: any, i: number) {
                newShared.rows!.splice(i, 0, e);
                broadcast('a', { a: { e, i } });
              },
              removed(e: any, i: number) {
                newShared.rows!.splice(i, 1);
                broadcast('r', { r: { e, i } });
              },
              changed(o: any, n: any, i: number) {
                newShared.rows![i] = n;
                broadcast('c', { c: { o, n, i } });
              },
              moved(e: any, o: number, n: number) {
                newShared.rows!.splice(o, 1);
                newShared.rows!.splice(n, 0, e);
                broadcast('m', { m: { e, o, n } });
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
          if (events.i && shared?.rows) sendChange(socket, { i: { r: shared.rows.slice() } }, request);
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
