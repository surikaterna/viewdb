var Cursor = require('../../dist/hybrid/cursor');
var LocalCursor = require('viewdb').Cursor;
var should = require('should');

describe('Cursor', function () {
  it.each(['local', 'remote'])('publishes the cache after the read callback when %s finishes last', (last) => {
    const row = { _id: 'sailing', held: true };
    let finish;
    const make = (name, rows) =>
      new LocalCursor(null, {}, null, (_query, done) => {
        if (name === last) finish = () => done(null, rows);
        else done(null, rows);
      });
    let cached;
    const cursor = new Cursor(
      {},
      make('local', []),
      make('remote', [row]),
      {},
      {
        cacheQueries: true,
        getCachedData: (_query, _skip, _limit, _sort, _project, done) => done(null, cached),
        onCacheUpdateCallback: (_query, _skip, _limit, _sort, _project, rows) => {
          cached = rows;
        }
      }
    );
    const readInside = vi.fn();
    cursor.toArray(() => cursor.toArray(readInside));
    finish();
    expect(readInside).not.toHaveBeenCalled();
    finish();
    expect(readInside).toHaveBeenCalledExactlyOnceWith(null, [row]);
    const readAfter = vi.fn();
    cursor.toArray(readAfter);
    expect(readAfter).toHaveBeenCalledExactlyOnceWith(null, [row]);
  });

  it('#toArray should return remote', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [{ _id: 1 }, { _id: 2 }]);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [{ _id: 1 }, { _id: 2 }]);
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, {});
      hcursor.toArray(function (err, result) {
        result.length.should.equal(2);
        resolve();
      });
    }));
  it('#toArray with localFirst should call callback twice', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [{ _id: 1 }, { _id: 2 }]);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [{ _id: 1 }, { _id: 2 }]);
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: true });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        if (++calls === 2) {
          resolve();
        }
      });
    }));
  it('#toArray with localFirst false should call callback once', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [{ _id: 1 }, { _id: 2 }]);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [{ _id: 1 }, { _id: 2 }]);
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        resolve();
      });
    }));
  it('#toArray with versions should merge correctly', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [
          { _id: 1, version: 1, local: true },
          { _id: 2, version: 2, local: true }
        ]);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [
          { _id: 1, version: 2, local: false },
          { _id: 2, version: 1, local: false }
        ]);
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        result[0].local.should.not.be.true;
        result[1].local.should.be.true;
        resolve();
      });
    }));

  it('#toArray with local data first should return correctly', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        setTimeout(function () {
          callback(null, [
            { _id: 1, version: 1, local: true },
            { _id: 2, version: 2, local: true }
          ]);
        }, 10);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [
          { _id: 1, version: 2, local: false },
          { _id: 2, version: 1, local: false }
        ]);
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        result[0].local.should.not.be.true;
        result[1].local.should.be.true;
        resolve();
      });
    }));
  it('#toArray should throw on local error', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(new Error());
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [
          { _id: 1, version: 2, local: false },
          { _id: 2, version: 1, local: false }
        ]);
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        should.exist(err);
        resolve();
      });
    }));
  it('#toArray should throw on remote error', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [
          { _id: 1, version: 2, local: false },
          { _id: 2, version: 1, local: false }
        ]);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(new Error());
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false, throwRemoteErr: true });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        should.exist(err);
        resolve();
      });
    }));
  it('#toArray should not throw on remote error if opted out', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(null, [
          { _id: 1, version: 2, local: false },
          { _id: 2, version: 1, local: false }
        ]);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(new Error());
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false, throwRemoteErr: false });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        should.not.exist(err);
        result.length.should.equal(2);
        resolve();
      });
    }));
  it('#toArray should not throw on using $elemMatch with $ne and $eq', () =>
    new Promise((resolve, reject) => {
      var query = { things: { $elemMatch: { name: { $eq: 'banana' }, category: { $ne: 'toy' } } } };
      var lcursor = new LocalCursor(null, query, null, function (query, callback) {
        setTimeout(function () {
          callback(null, [
            {
              _id: 1,
              things: [
                { name: 'banana', category: 'fruit' },
                { name: 'orange', category: 'toy' }
              ],
              version: 1,
              local: true
            },
            {
              _id: 2,
              things: [
                { name: 'banana', category: 'toy' },
                { name: 'orange', category: 'fruit' }
              ],
              version: 2,
              local: true
            }
          ]);
        }, 10);
      });
      var rcursor = new LocalCursor(null, query, null, function (query, callback) {
        callback(new Error());
      });
      var hcursor = new Cursor(query, lcursor, rcursor, {}, { localFirst: false, throwRemoteErr: false });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        should.not.exist(err);
        result.length.should.equal(1);
        result[0].things[0].name.should.equal('banana');
        result[0].things[0].category.should.equal('fruit');
        resolve();
      });
    }));
  it('#toArray should not throw on remote error if opted out and delayed local response', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        setTimeout(function () {
          callback(null, [
            { _id: 1, version: 1, local: true },
            { _id: 2, version: 2, local: true }
          ]);
        }, 10);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(new Error());
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false, throwRemoteErr: false });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        should.not.exist(err);
        result.length.should.equal(2);
        resolve();
      });
    }));
  it('#toArray should throw on remote error if not opted out and delayed local response', () =>
    new Promise((resolve, reject) => {
      var lcursor = new LocalCursor(null, {}, null, function (query, callback) {
        setTimeout(function () {
          callback(null, [
            { _id: 1, version: 1, local: true },
            { _id: 2, version: 2, local: true }
          ]);
        }, 10);
      });
      var rcursor = new LocalCursor(null, {}, null, function (query, callback) {
        callback(new Error());
      });
      var hcursor = new Cursor({}, lcursor, rcursor, {}, { localFirst: false, throwRemoteErr: true });
      var calls = 0;
      hcursor.toArray(function (err, result) {
        should.exist(err);
        resolve();
      });
    }));
});
