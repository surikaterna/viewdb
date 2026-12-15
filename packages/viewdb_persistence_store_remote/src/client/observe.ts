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
    var stopped = false;
    var events = {
      i: !_.isNil(options.init),
      a: !_.isNil(options.added),
      r: !_.isNil(options.removed),
      c: !_.isNil(options.changed),
      m: !_.isNil(options.moved)
    };

    var params = buildParams({ events: events }, query, collection);
    var currentHandle: { stop: () => void } | null = null;

    var startObserver = function (): void {
      currentHandle = collection._client.subscribe(params, function (err: Error | null, result: any) {
        if (stopped) return;
        if (err) {
          currentHandle!.stop();
          startObserver();
          return;
        }
        _.forEach(result.changes, function (c: any) {
          if (c.i) {
            options.init?.(c.i.r);
          } else if (c.a) {
            options.added?.(c.a.e, c.a.i);
          } else if (c.r) {
            options.removed?.(c.r.e, c.r.i);
          } else if (c.c) {
            options.changed?.(c.c.o, c.c.n, c.c.i);
          } else if (c.m) {
            options.moved?.(c.m.e, c.m.o, c.m.n);
          }
        });
      });
    };

    startObserver();

    return {
      stop: function () {
        if (stopped) return;
        stopped = true;
        if (currentHandle) {
          currentHandle.stop();
          currentHandle = null;
        }
      }
    } as any;
  }
}

export = Observer;
