const ViewDb = require('../..');
const { TimestampPlugin, VersioningPlugin } = ViewDb.plugins;

const createdAt = Date.UTC(2026, 0, 1);
const updatedAt = createdAt + 1_000;

function readDocuments(collection) {
  return new Promise((resolve, reject) => {
    collection
      .find({})
      .sort({ _id: 1 })
      .toArray((err, documents) => (err ? reject(err) : resolve(documents)));
  });
}

describe('Viewdb timestamp plugin', () => {
  let collection;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(createdAt);
    const viewDb = new ViewDb();
    new TimestampPlugin(viewDb);
    new VersioningPlugin(viewDb);
    collection = viewDb.collection('test');
  });

  afterEach(() => vi.useRealTimers());

  it('should add changeDateTime and createDateTime timestamp on insert', async () => {
    collection.insert({ id: '123' });
    expect(await readDocuments(collection)).toEqual([expect.objectContaining({ id: '123', createDateTime: createdAt, changeDateTime: createdAt })]);
  });

  it('should add changeDateTime and createDateTime timestamp on bulk insert', async () => {
    collection.insert([{ _id: '123' }, { _id: '999' }]);
    expect(await readDocuments(collection)).toEqual([
      expect.objectContaining({ _id: '123', createDateTime: createdAt, changeDateTime: createdAt }),
      expect.objectContaining({ _id: '999', createDateTime: createdAt, changeDateTime: createdAt })
    ]);
  });

  it('should update changeDateTime on bulk save', async () => {
    collection.insert([{ _id: '123' }, { _id: '999' }]);
    const [first, second] = await readDocuments(collection);
    vi.setSystemTime(updatedAt);
    collection.save([
      { ...first, name: 'Pelle' },
      { ...second, name: 'Kalle' }
    ]);
    expect(await readDocuments(collection)).toEqual([
      expect.objectContaining({ _id: '123', name: 'Pelle', createDateTime: createdAt, changeDateTime: updatedAt }),
      expect.objectContaining({ _id: '999', name: 'Kalle', createDateTime: createdAt, changeDateTime: updatedAt })
    ]);
  });

  it('should update changeDateTime on save', async () => {
    collection.insert({ id: '123' });
    const [document] = await readDocuments(collection);
    vi.setSystemTime(updatedAt);
    collection.save({ ...document, name: 'Pelle' });
    expect(await readDocuments(collection)).toEqual([
      expect.objectContaining({ id: '123', name: 'Pelle', createDateTime: createdAt, changeDateTime: updatedAt })
    ]);
  });

  it('should skip changing timestamp with skipTimestamp option on save', async () => {
    collection.insert({ id: '123' });
    const [document] = await readDocuments(collection);
    vi.setSystemTime(updatedAt);
    collection.save({ ...document, name: 'Pelle' }, { skipTimestamp: true });
    expect(await readDocuments(collection)).toEqual([
      expect.objectContaining({ id: '123', name: 'Pelle', createDateTime: createdAt, changeDateTime: createdAt })
    ]);
  });

  it('should work together with version plugin', async () => {
    collection.insert({ id: '123' });
    const [document] = await readDocuments(collection);
    vi.setSystemTime(updatedAt);
    collection.save({ ...document, name: 'Pelle' });
    expect(await readDocuments(collection)).toEqual([
      expect.objectContaining({ id: '123', name: 'Pelle', version: 1, createDateTime: createdAt, changeDateTime: updatedAt })
    ]);
  });
});
