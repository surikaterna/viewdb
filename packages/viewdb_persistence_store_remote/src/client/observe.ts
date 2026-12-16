import _ = require('lodash');
import { v4 as uuid } from 'uuid';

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
    let registered = false;
    let stopped = false;
    var events = {
      i: !_.isNil(options.init),
      a: !_.isNil(options.added),
      r: !_.isNil(options.removed),
      c: !_.isNil(options.changed),
      m: !_.isNil(options.moved)
    };

    var params = buildParams({ events: events }, query, collection);
    let currentHandle: { stop: () => void };
    const startObserver = () => {
      registered = false;
      currentHandle = collection._client.subscribe(params, (err: Error | null, result: any) => {
        if (stopped) return;
        if (err) {
          currentHandle.stop();
          startObserver();
          return;
        }
        if (result.handle) registered = true;
        if (!registered && !collection._client.waitsForReadiness) return;
        for (const change of result.changes ?? []) {
          if (stopped) break;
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
        currentHandle.stop();
      }
    } as any;
  }
}

export = Observer;
