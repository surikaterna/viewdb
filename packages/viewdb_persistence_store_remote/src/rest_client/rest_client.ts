import debug = require('debug');
import _ = require('lodash');
import { VdbClient } from '../types';

var warn = debug('viewdb:warn');
var merge = require('viewdb').merge;
var axios: any = require('axios');

class Client implements VdbClient {
  _pollInterval: number;
  _baseUri: string;
  _requestOptions: { headers: Record<string, string> };

  constructor(url: string, headers?: any, options?: any) {
    if (!url) {
      throw Error('Cannot use REST viewdb client without URL');
    }
    this._pollInterval = (options && options.pollInterval) || 1000 * 30;

    if (url.slice(-1) === '/') {
      this._baseUri = url.substring(0, url.length - 1);
    } else {
      this._baseUri = url;
    }

    this._requestOptions = {
      headers: headers
    };
  }

  _callRestService(path: string, payload: any, callback: any): void {
    var params: string[] = [];
    _.forEach(Object.keys(payload), function (key: string) {
      params.push(key + '=' + encodeURIComponent(JSON.stringify(payload[key])));
    });
    var uri = this._baseUri + '/' + path;
    if (params.length > 0) {
      uri += '?' + params.join('&');
    }
    const options = _.assign({}, this._requestOptions, { url: uri });
    axios(options)
      .then(function (response: any) {
        callback(null, response.data);
      })
      .catch(function (err: Error | null) {
        if (_.isUndefined(callback)) {
          warn('API call failed. Error message: ' + err);
        } else {
          callback(err);
        }
      });
  }

  request(payload: any, callback?: any): void {
    if (!payload['observe.stop']) {
      var request: any = { q: payload.find || payload.observe };
      if (payload.skip) {
        request.skip = payload.skip;
      }
      if (payload.sort) {
        request.sort = payload.sort;
      }
      if (payload.limit) {
        request.limit = payload.limit;
      }
      if (payload.method) {
        request.method = payload.method;
      }
      this._callRestService(payload.collection, request, callback);
    }
  }

  subscribe(payload: any, callback: any): { stop: () => void } {
    var self = this;
    let cache: any[] | undefined;
    let pending = false;
    let stopped = false;
    payload.find = payload.observe;
    function poll() {
      if (pending || stopped) return;
      pending = true;
      self.request(payload, function (err: Error | null, result: any) {
        pending = false;
        if (stopped) return;
        if (err) return callback(err);
        if (!cache && payload.events?.i) {
          const snapshot = Array.isArray(result) ? result : _.toArray(result);
          cache = snapshot.slice();
          callback(null, { changes: [{ i: { r: snapshot } }] });
          return;
        }
        var delta: any[] = [];
        cache = merge(cache ?? [], result, {
          comparatorId: (a: any, b: any) => (a._id ?? a.id) === (b._id ?? b.id),
          added: (e: any, i: number) => delta.push({ a: { e, i } }),
          removed: (e: any, i: number) => delta.push({ r: { e, i } }),
          changed: (o: any, n: any, i: number) => delta.push({ c: { o, n, i } }),
          moved: (e: any, o: number, n: number) => delta.push({ m: { e, o, n } })
        });
        callback(null, { changes: delta });
      });
    }

    var pollId = setInterval(poll, this._pollInterval);
    // do first call now
    poll();
    return {
      stop: function () {
        stopped = true;
        clearInterval(pollId);
      }
    };
  }
}

export = Client;
