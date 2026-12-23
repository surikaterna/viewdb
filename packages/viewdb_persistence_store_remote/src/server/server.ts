import _ = require('lodash');
import { Logger } from 'slf';
import { v4 as uuid } from 'uuid';
import type { VdbReadinessReply, VdbSocket } from '../types';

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
  startSnapshot?: () => void;
}

interface SharedObserver {
  initialized: boolean;
  revision: number;
  handle: { stop: () => void; getStats?: () => { evalCount: number; matchCount: number; rawChangedCount: number; emittedChangedCount: number } } | null;
  consumers: Map<string, ConsumerCallbacks>;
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

function broadcastChange(shared: SharedObserver, event: 'a' | 'r' | 'c' | 'm', value: object): void {
  shared.revision++;
  const change = { [event]: value };
  shared.consumers.forEach((entry) => {
    if (entry.ready && entry.events[event]) sendChange(entry.socket, change, entry.request);
  });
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
  constructor(
    viewdb: any,
    socket: VdbSocket,
    queryDecorator?: any,
    globalLimit?: number,
    readPreference?: any,
    batchMs?: number,
    contextReady?: Promise<void>
  ) {
    var _observers: Record<string, ObserveRegistration> = {};
    var _queryDecorator: any;
    var _socketId = uuid();
    let readiness: VdbReadinessReply = contextReady ? null : { generation: _socketId };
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
      // Socket.IO flushes buffered packets before the client's connect listener.
      // Legacy requests have no generation; opted-in requests must match this handler.
      if (_disconnected || (request.generation !== undefined && (!readiness || !('generation' in readiness) || request.generation !== _socketId))) {
        return;
      }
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

          var consumerId = _socketId + ':' + observeId;
          var key = observeKey(request.p.collection, decoratedQuery, request.p.sort, effectiveLimit, request.p.skip, request.p.project);
          var events = request.p.events || { i: true, a: true, r: true, c: true, m: true };

          var consumer: ConsumerCallbacks = {
            request: request,
            socket: socket,
            events: events,
            ready: false
          };

          const shared = registry.get(key);
          let afterAck: (() => void) | undefined;
          if (shared) {
            shared.consumers.set(consumerId, consumer);
            if (events.i) {
              const isCurrent = () => _observers[observeId]?.token === registrationToken && shared.consumers.get(consumerId) === consumer;
              const snapshot = () => {
                if (!isCurrent()) return;
                const initCursor = viewdb.collection(request.p.collection).find(decoratedQuery);
                if (readPreference && initCursor.setReadPreference) initCursor.setReadPreference(readPreference);
                if (request.p.sort) initCursor.sort(request.p.sort);
                if (effectiveLimit !== undefined) initCursor.limit(effectiveLimit);
                if (_.isNumber(request.p.skip)) initCursor.skip(request.p.skip);
                if (request.p.project && initCursor.project) initCursor.project(request.p.project);
                const revision = shared.revision;
                initCursor.toArray((err: Error | null, result: unknown) => {
                  initCursor.close(function (_err: Error | null) {});
                  if (!isCurrent()) return;
                  if (revision !== shared.revision) {
                    // Deltas emitted during the read were not delivered to this consumer.
                    // Re-read instead of pairing an older snapshot with newer delta indices.
                    queueMicrotask(snapshot);
                    return;
                  }
                  if (!err && result) sendChange(socket, { i: { r: result } }, request);
                  consumer.ready = true;
                });
              };
              if (shared.initialized) afterAck = snapshot;
              else consumer.startSnapshot = snapshot;
            } else {
              consumer.ready = true;
            }
          } else {
            // Create new shared observer
            var newShared: SharedObserver = {
              handle: null,
              consumers: new Map(),
              initialized: false,
              revision: 0
            };
            newShared.consumers.set(consumerId, consumer);
            registry.set(key, newShared);

            var cursor = viewdb.collection(request.p.collection).find(decoratedQuery);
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
            if (request.p.project) {
              cursor.project(request.p.project);
            }

            var observeOptions: any = {
              init: function (result: unknown) {
                newShared.revision++;
                newShared.initialized = true;
                const initialize = () => {
                  if (newShared.consumers.get(consumerId) === consumer) {
                    if (events.i) sendChange(socket, { i: { r: result } }, request);
                    consumer.ready = true;
                  }
                  newShared.consumers.forEach((entry) => {
                    const start = entry.startSnapshot;
                    if (!start) return;
                    entry.startSnapshot = undefined;
                    queueMicrotask(start);
                  });
                };
                // Some backing stores initialize synchronously, before the handle is acknowledged.
                if (newShared.handle) initialize();
                else afterAck = initialize;
              },
              added: function (e: any, index: number) {
                broadcastChange(newShared, 'a', { e: e, i: index });
              },
              removed: function (e: any, index: number) {
                broadcastChange(newShared, 'r', { e: e, i: index });
              },
              changed: function (asis: any, tobe: any, index: number) {
                broadcastChange(newShared, 'c', { o: asis, n: tobe, i: index });
              },
              moved: function (e: any, oldIndex: number, newIndex: number) {
                broadcastChange(newShared, 'm', { e: e, o: oldIndex, n: newIndex });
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
          afterAck?.();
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
    socket.on('/vdb/ready/request', (ack: (reply: VdbReadinessReply) => void) => {
      if (!_disconnected && typeof ack === 'function') ack(readiness);
    });
    const notify = () => {
      if (!_disconnected) socket.emit('/vdb/ready');
    };
    if (contextReady) {
      void contextReady.then(
        () => {
          readiness = { generation: _socketId };
          notify();
        },
        (error) => {
          if (_disconnected) return;
          LOG.warn('ViewDB context restoration failed: %s', error);
          readiness = { error: 'ViewDB context restoration failed' };
          notify();
        }
      );
    } else notify();
  }
}

export = ViewDbSocketServer;
