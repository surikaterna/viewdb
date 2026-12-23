const { promisify } = require('node:util');
const ViewDb = require('../..');
const { TimestampPlugin, VersioningPlugin } = ViewDb.plugins;

const insertedAt = Date.UTC(2026, 0, 1);
const savedAt = insertedAt + 1000;

function readRows(collection) {
  const cursor = collection.find({}).sort({ _id: 1 });
  return promisify(cursor.toArray.bind(cursor))();
}

describe('Viewdb timestamp plugin', () => {
  let collection;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(insertedAt);
    const viewDb = new ViewDb();
    new TimestampPlugin(viewDb);
    new VersioningPlugin(viewDb);
    collection = viewDb.collection('test');
  });

  afterEach(() => vi.useRealTimers());

  it('should add changeDateTime and createDateTime timestamp on insert', async () => {
    collection.insert({ _id: '123' });

    expect(await readRows(collection)).toMatchObject([{ _id: '123', createDateTime: insertedAt, changeDateTime: insertedAt }]);
  });

  it('should add changeDateTime and createDateTime timestamp on bulk insert', async () => {
    collection.insert([{ _id: '123' }, { _id: '999' }]);

    expect(await readRows(collection)).toMatchObject([
      { _id: '123', createDateTime: insertedAt, changeDateTime: insertedAt },
      { _id: '999', createDateTime: insertedAt, changeDateTime: insertedAt }
    ]);
  });

  it('should update changeDateTime on bulk save', async () => {
    collection.insert([{ _id: '123' }, { _id: '999' }]);
    const [first, second] = await readRows(collection);
    vi.setSystemTime(savedAt);
    collection.save([
      { ...first, name: 'Pelle' },
      { ...second, name: 'Kalle' }
    ]);

    expect(await readRows(collection)).toMatchObject([
      { _id: '123', name: 'Pelle', createDateTime: insertedAt, changeDateTime: savedAt },
      { _id: '999', name: 'Kalle', createDateTime: insertedAt, changeDateTime: savedAt }
    ]);
  });

  it('should update changeDateTime on save', async () => {
    const doc = { _id: '123' };
    collection.insert(doc);
    vi.setSystemTime(savedAt);
    collection.save({ ...doc, name: 'Pelle' });

    expect(await readRows(collection)).toMatchObject([{ name: 'Pelle', createDateTime: insertedAt, changeDateTime: savedAt }]);
  });

  it('should skip changing timestamp with skipTimestamp option on save', async () => {
    const doc = { _id: '123' };
    collection.insert(doc);
    vi.setSystemTime(savedAt);
    collection.save({ ...doc, name: 'Pelle' }, { skipTimestamp: true });

    expect(await readRows(collection)).toMatchObject([{ name: 'Pelle', createDateTime: insertedAt, changeDateTime: insertedAt }]);
  });

  it('should work together with version plugin', async () => {
    const doc = { _id: '123' };
    collection.insert(doc);
    vi.setSystemTime(savedAt);
    collection.save({ ...doc, name: 'Pelle', version: undefined });

    expect(await readRows(collection)).toMatchObject([{ version: 0, name: 'Pelle', createDateTime: insertedAt, changeDateTime: savedAt }]);
  });
});
