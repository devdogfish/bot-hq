import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET = 'loopback-profile-test';

const { db } = await import('../server/dist/db.js');
const { syncProfile, savePhoto, TelegramError } = await import('../server/dist/telegram-profile.js');

/** A Telegram bot in memory: a new photo gets a new id. */
function telegram(name, photo) {
  const t = { name_: name, photo_: photo ? Buffer.from(photo) : null, version: 1, writes: [], fail: null };
  t.open = () => ({
    name: async () => t.name_,
    setName: async (value) => { if (t.fail) throw t.fail; t.writes.push('name'); t.name_ = value; },
    photo: async () => (t.photo_ ? { id: `p${t.version}`, fileId: 'f' } : null),
    download: async () => t.photo_,
    setPhoto: async (jpeg) => { t.writes.push('photo'); t.photo_ = jpeg; t.version++; },
    removePhoto: async () => { t.writes.push('remove'); t.photo_ = null; },
  });
  return t;
}

db.prepare("INSERT INTO users(id,email,name,created_at) VALUES ('u','a@example.test','a',1)").run();
function bot(id, name) {
  db.prepare("INSERT INTO bots(id,user_id,name,telegram_token,created_at,updated_at) VALUES (?,'u',?,'1:t',1,1)").run(id, name);
  return () => db.prepare('SELECT name, photo FROM bots WHERE id=?').get(id);
}
const rename = (id, name) => db.prepare('UPDATE bots SET name=? WHERE id=?').run(name, id);

test('the first sync takes Telegram, then each side follows the other without echo', async () => {
  const row = bot('b1', 'Old');
  const t = telegram('Trevor', 'one');
  assert.equal(await syncProfile('b1', t.open), true);
  assert.equal(row().name, 'Trevor');
  assert.equal(String(row().photo), 'one');
  assert.equal(await syncProfile('b1', t.open), false);
  assert.deepEqual(t.writes, []);

  t.name_ = 'Trevor T'; t.photo_ = Buffer.from('two'); t.version++;
  await syncProfile('b1', t.open);
  assert.equal(row().name, 'Trevor T');
  assert.equal(String(row().photo), 'two');

  rename('b1', 'Max'); savePhoto('b1', Buffer.from('three'));
  await syncProfile('b1', t.open);
  await syncProfile('b1', t.open);
  assert.equal(t.name_, 'Max');
  assert.equal(String(t.photo_), 'three');
  assert.deepEqual(t.writes, ['name', 'photo']);

  savePhoto('b1', null);
  await syncProfile('b1', t.open);
  assert.equal(t.photo_, null);
  t.photo_ = Buffer.from('four'); t.version++;
  await syncProfile('b1', t.open);
  assert.equal(String(row().photo), 'four');
  t.photo_ = null;
  await syncProfile('b1', t.open);
  assert.equal(row().photo, null);
});

test('a photo only Bot HQ has goes to Telegram on the first sync', async () => {
  bot('b2', 'Stacy');
  savePhoto('b2', Buffer.from('mine'));
  const t = telegram('Stacy', null);
  await syncProfile('b2', t.open);
  assert.equal(String(t.photo_), 'mine');
});

test('a rename Telegram refuses stays and is tried again after its wait', async (context) => {
  const row = bot('b3', 'Tony');
  const t = telegram('Tony', null);
  await syncProfile('b3', t.open);
  rename('b3', 'Anthony');
  t.fail = new TelegramError('setMyName: Too Many Requests', 60);
  context.mock.method(console, 'warn', () => {});
  await syncProfile('b3', t.open);
  t.fail = null;
  await syncProfile('b3', t.open);
  assert.equal(t.name_, 'Tony');
  assert.equal(row().name, 'Anthony');
  context.mock.method(Date, 'now', () => new Date().getTime() + 61_000);
  await syncProfile('b3', t.open);
  assert.equal(t.name_, 'Anthony');
});
