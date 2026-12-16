var nock = require('nock');
var Client = require('../..').RestClient;
var Store = require('../..').Client;
var should = require('should');
var mockResponse = require('./mock-response.json');
var _ = require('lodash');

var testOptions = {
  pollInterval: 15
};

describe('RestClient', function () {
  afterEach(function () {
    nock.cleanAll();
  });
  it('#request should work', () =>
    new Promise((resolve, reject) => {
      var restClient = new Client('http://www.example.com/', {}, testOptions);
      nock('http://www.example.com').get('/party?q=%7B%22name%22%3A%22Firstname%22%7D').reply(200, mockResponse);

      restClient.request({ find: { name: 'Firstname' }, collection: 'party' }, function (err, result) {
        should.deepEqual(result, mockResponse);
        resolve();
      });
    }));

  it('#skiplimit url should be correct', () =>
    new Promise((resolve, reject) => {
      var restClient = new Client('http://www.example.com/', {}, testOptions);
      nock('http://www.example.com')
        .get('/party?q=%7B%22name%22%3A%22Firstname%22%7D&skip=50&limit=77')
        .reply(function () {
          resolve();
          return [201, mockResponse, {}];
        });
      var store = new Store(restClient);
      store
        .collection('party')
        .find({ name: 'Firstname' })
        .skip(50)
        .limit(77)
        .toArray(function () {});
    }));

  it('#observe should work', () =>
    new Promise((resolve, reject) => {
      var restClient = new Client('http://www.example.com/', {}, testOptions);
      var handle;
      var realDone = _.after(2, function () {
        handle.stop();
        resolve();
      });
      nock('http://www.example.com')
        .persist() // keep nock alive after first call
        .get('/shipment?q=%7B%22name%22%3A%22a%22%7D&skip=1&limit=100')
        .reply(function () {
          realDone();
          return [201, mockResponse, {}];
        });

      // {observe:this._query, collection:this._collection._name, events:events}
      handle = restClient.subscribe({ observe: { name: 'a' }, collection: 'shipment', events: {}, skip: 1, limit: 100 }, function () {});
    }));

  it('#observe should stop when calling stop', () =>
    new Promise((resolve, reject) => {
      const restClient = new Client('http://www.example.com/', {}, testOptions);
      let hitCount = 0;
      let stop;

      nock('http://www.example.com')
        .persist() // keep nock alive after first call
        .get('/parcel?q=%7B%22name%22%3A%22a%22%7D')
        .reply(function () {
          hitCount++;
          stop();
          return [201, mockResponse, {}];
        });

      const observer = restClient.subscribe({ observe: { name: 'a' }, collection: 'parcel', events: {} }, function () {});
      stop = _.after(1, observer.stop);

      setTimeout(function () {
        hitCount.should.equal(1);
        resolve();
      }, 15);
    }));

  it('keeps the prior snapshot on poll failure and resumes with deltas on the next success', () => {
    vi.useFakeTimers();
    const restClient = new Client('http://www.example.com', {}, testOptions);
    const pending = [];
    vi.spyOn(restClient, 'request').mockImplementation((_payload, done) => pending.push(done));
    const a = { _id: 'a', held: false };
    const b = { _id: 'b', held: false };
    const held = { ...b, held: true };
    const init = vi.fn();
    const added = vi.fn();
    const changed = vi.fn();
    const removed = vi.fn();
    const handle = new Store(restClient).collection('party').find({}).observe({ init, added, changed, removed });
    try {
      pending.shift()(null, [a, b]);
      expect(init).toHaveBeenCalledExactlyOnceWith([a, b]);
      vi.advanceTimersByTime(testOptions.pollInterval);
      pending.shift()(new Error('temporary HTTP failure'));
      expect(pending).toEqual([]);
      expect(removed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(testOptions.pollInterval);
      pending.shift()(null, [a, held]);
      expect(changed).toHaveBeenCalledExactlyOnceWith(b, held, 1);
      expect(added).not.toHaveBeenCalled();
      expect(init).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(testOptions.pollInterval);
      pending.shift()(null, []);
      expect(removed.mock.calls).toEqual([
        [a, 0],
        [held, 0]
      ]);
      vi.advanceTimersByTime(testOptions.pollInterval);
      handle.stop();
      pending.shift()(null, [a]);
      expect(added).not.toHaveBeenCalled();
    } finally {
      handle.stop();
      vi.useRealTimers();
    }
  });

  it('#observe should notify changes', () =>
    new Promise((resolve, reject) => {
      const restClient = new Client('http://www.example.com', {}, testOptions);

      // mock returning response with data - dies after one hit
      nock('http://www.example.com').get('/party?q=%7B%22name%22%3A%22a%22%7D').reply(201, mockResponse);
      // mock returning empty response
      nock('http://www.example.com').get('/party?q=%7B%22name%22%3A%22a%22%7D').reply(201, {});

      let hits = 0;
      const verify = function (res) {
        ++hits;
        if (hits === 1) {
          should.equal(res.changes[0].a.e.name, 'firstName');
          should.equal(res.changes.length, 1);
        }
        if (hits === 2) {
          handle.stop();
          should.equal(res.changes[0].r.e.name, 'firstName');
          resolve();
        }
      };

      const handle = restClient.subscribe({ observe: { name: 'a' }, collection: 'party', events: {} }, function (err, res) {
        if (res) {
          verify(res);
        }
      });
    }));
});
