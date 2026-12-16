import _ = require('lodash');
import { v4 as uuid } from 'uuid';
import { legacySocketReconnected } from '../types';

var buildParams = function (defaults: any, query: any, collection: any): any {
  var skip: any, limit: any, sort: any, project: any;
  if (query.query) {
    skip = query.skip;
    limit = query.limit;
    sort = query.sort;
    project = query.project;
  }
  var params: any = _.defaults(
    {
      id: uuid(),
      observe: query.query || query,
      collection: collection._name,
      skip: skip,
      limit: limit,
      sort: sort
    },
    defaults
  );
  if (project) {
    params.project = project;
  }
  return params;
};

class Observer {
  constructor(collection: any, options: any, query: any) {
    let stopped = false;
    var events = {
      i: !_.isNil(options.init),
      a: !_.isNil(options.added),
      r: !_.isNil(options.removed),
      c: !_.isNil(options.changed),
      m: !_.isNil(options.moved)
    };

    var params = buildParams({ events: events }, query, collection);
    let currentHandle: { stop: () => void } | undefined;
    let generation = 0;
    const startObserver = () => {
      const active = ++generation;
      currentHandle = collection._client.subscribe(params, (err: Error | null, result: any) => {
        if (stopped || active !== generation) return;
        if (err) {
          if (err === legacySocketReconnected) startObserver();
          return;
        }
        // The transport correlates changes with this subscription even before its handle arrives.
        for (const change of result.changes ?? []) {
          if (stopped || active !== generation) break;
          if (change.i) options.init?.(change.i.r);
          else if (change.a) options.added?.(change.a.e, change.a.i);
          else if (change.r) options.removed?.(change.r.e, change.r.i);
          else if (change.c) options.changed?.(change.c.o, change.c.n, change.c.i);
          else if (change.m) options.moved?.(change.m.e, change.m.o, change.m.n);
        }
      });
    };

    startObserver();
    return {
      stop: () => {
        if (stopped) return;
        stopped = true;
        if (currentHandle) currentHandle.stop();
        else collection._client.request({ 'observe.stop': { h: params.id } });
      }
    } as any;
  }
}

export = Observer;
