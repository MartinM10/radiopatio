import assert from 'node:assert';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import sharp from 'sharp';
import { buildApp } from '../app';
import { config } from '../config';
import { pool } from '../db';
import { runMigrations } from '../db/migrate';
import { setPushSender } from '../lib/notify';
import { devHeaders } from './helpers';

let photo: string;
const admin = { 'x-admin-token': config.adminToken, 'content-type': 'application/json' };

test.before(async () => {
  await runMigrations();
  photo = `data:image/png;base64,${(
    await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 30, g: 120, b: 200 } } }).png().toBuffer()
  ).toString('base64')}`;
  setPushSender(async () => ({ invalidTokens: [] }));
});

test.after(async () => {
  setPushSender(null);
  await pool.end();
});

const baseLat = 38 + Math.random() * 4;
const baseLng = -6 + Math.random() * 4;
let n = 0;
const spot = () => ({ lat: baseLat + ++n * 0.01, lng: baseLng });

type App = ReturnType<typeof buildApp>;

async function publishWithPhoto(app: App, label: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/incidents',
    headers: await devHeaders(label),
    payload: { category: 'arbol', zone: spot(), description: `Árbol caído con foto ${Math.random().toString(36).slice(2)} xqz`, photo },
  });
  assert.strictEqual(res.statusCode, 201, res.body);
  return JSON.parse(res.body).data.id as string;
}

const flagPhoto = async (app: App, id: string, who: string) =>
  app.inject({ method: 'POST', url: `/api/incidents/${id}/photo/flag`, headers: await devHeaders(who) });

const publicPhoto = (app: App, id: string) => app.inject({ method: 'GET', url: `/api/incidents/${id}/photo` });

const hasPhoto = async (app: App, id: string, who = 'viewer') => {
  const res = await app.inject({ method: 'GET', url: `/api/incidents/${id}`, headers: await devHeaders(who) });
  assert.strictEqual(res.statusCode, 200, res.body);
  return JSON.parse(res.body).data.hasPhoto as boolean;
};

test('denunciar la foto la oculta en el acto, sin ocultar el aviso', async () => {
  const app = buildApp();
  try {
    const id = await publishWithPhoto(app, 'photo-author-1');
    assert.strictEqual((await publicPhoto(app, id)).statusCode, 200);

    assert.strictEqual((await flagPhoto(app, id, 'photo-author-1')).statusCode, 403, 'el autor no denuncia su propia foto');

    const res = await flagPhoto(app, id, 'photo-reporter-1');
    assert.strictEqual(res.statusCode, 200, res.body);
    assert.deepStrictEqual(JSON.parse(res.body).data, { flagged: true, alreadyFlagged: false, hidden: true });

    assert.strictEqual((await publicPhoto(app, id)).statusCode, 404, 'la foto ya no se sirve');
    assert.strictEqual(await hasPhoto(app, id), false);
    const { rows } = await pool.query(`SELECT status, flags_count FROM incidents WHERE id = $1`, [id]);
    assert.deepStrictEqual(rows[0], { status: 'active', flags_count: 0 }, 'el aviso sigue visible y sin denuncias propias');

    const again = await flagPhoto(app, id, 'photo-reporter-1');
    assert.strictEqual(JSON.parse(again.body).data.alreadyFlagged, true);

    const log = await pool.query(`SELECT action, actor FROM moderation_log WHERE incident_id = $1`, [id]);
    assert.deepStrictEqual(log.rows, [{ action: 'photo-auto-hide', actor: 'sistema' }]);
  } finally {
    await app.close();
  }
});

test('un aviso sin foto no se puede denunciar por la foto', async () => {
  const app = buildApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/incidents',
      headers: await devHeaders('no-photo-author'),
      payload: { category: 'arbol', zone: spot(), description: `Árbol sin foto ${Math.random().toString(36).slice(2)} xqz` },
    });
    const id = JSON.parse(res.body).data.id as string;
    assert.strictEqual((await flagPhoto(app, id, 'no-photo-reporter')).statusCode, 404);
  } finally {
    await app.close();
  }
});

test('el moderador ve la foto oculta, y la restaura o la borra', async () => {
  const app = buildApp();
  try {
    const restored = await publishWithPhoto(app, 'photo-author-2');
    await flagPhoto(app, restored, 'photo-reporter-2');

    assert.strictEqual((await app.inject({ method: 'GET', url: `/api/admin/incidents/${restored}/photo` })).statusCode, 401);
    const view = await app.inject({ method: 'GET', url: `/api/admin/incidents/${restored}/photo`, headers: admin });
    assert.strictEqual(view.statusCode, 200);
    assert.strictEqual(view.headers['cache-control'], 'no-store');

    const queue = JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/moderation', headers: admin })).body).data as {
      id: string;
      photoHidden: boolean;
      photoFlags: number;
    }[];
    const item = queue.find((q) => q.id === restored);
    assert.ok(item, 'una foto denunciada entra en la cola aunque el aviso no tenga denuncias');
    assert.strictEqual(item.photoHidden, true);
    assert.strictEqual(item.photoFlags, 1);

    const decide = (id: string, body: unknown, headers: Record<string, string> = admin) =>
      app.inject({ method: 'POST', url: `/api/admin/incidents/${id}/photo`, headers, payload: JSON.stringify(body) });

    assert.strictEqual((await decide(restored, { action: 'restore' }, { 'content-type': 'application/json' })).statusCode, 401);
    assert.strictEqual((await decide(restored, { action: 'esconder' })).statusCode, 400);
    assert.strictEqual((await decide(restored, { action: 'restore', reason: 'Es un árbol, no hay nadie' })).statusCode, 200);
    assert.strictEqual((await publicPhoto(app, restored)).statusCode, 200, 'restaurada');
    assert.strictEqual(JSON.parse((await flagPhoto(app, restored, 'photo-reporter-2')).body).data.alreadyFlagged, true, 'quien ya la denunció no la vuelve a ocultar');
    assert.strictEqual((await publicPhoto(app, restored)).statusCode, 200);

    const removed = await publishWithPhoto(app, 'photo-author-3');
    await flagPhoto(app, removed, 'photo-reporter-3');
    assert.strictEqual((await decide(removed, { action: 'remove', reason: 'Se ve una matrícula' })).statusCode, 200);
    const { rows } = await pool.query(`SELECT photo, photo_hidden, status FROM incidents WHERE id = $1`, [removed]);
    assert.deepStrictEqual(rows[0], { photo: null, photo_hidden: false, status: 'active' }, 'bytes borrados, aviso intacto');
    assert.strictEqual(await hasPhoto(app, removed), false);
    assert.strictEqual((await decide(removed, { action: 'restore' })).statusCode, 404, 'ya no hay foto que restaurar');

    const log = await pool.query(`SELECT action FROM moderation_log WHERE incident_id = ANY($1) ORDER BY id`, [[restored, removed]]);
    assert.deepStrictEqual(
      log.rows.map((r) => r.action),
      ['photo-auto-hide', 'photo-restore', 'photo-auto-hide', 'photo-remove'],
    );
  } finally {
    await app.close();
  }
});

test('con un umbral mayor, una sola denuncia no basta', async () => {
  const app = buildApp();
  const prev = config.photoFlagsBeforeHide;
  config.photoFlagsBeforeHide = 2;
  try {
    const id = await publishWithPhoto(app, 'photo-author-4');
    assert.strictEqual(JSON.parse((await flagPhoto(app, id, 'photo-reporter-4a')).body).data.hidden, false);
    assert.strictEqual((await publicPhoto(app, id)).statusCode, 200);
    assert.strictEqual(JSON.parse((await flagPhoto(app, id, 'photo-reporter-4b')).body).data.hidden, true);
    assert.strictEqual((await publicPhoto(app, id)).statusCode, 404);
  } finally {
    config.photoFlagsBeforeHide = prev;
    await app.close();
  }
});

test('al ocultar una foto avisa por webhook, sin la foto ni el texto del aviso', async () => {
  const app = buildApp();
  const received: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push(body);
      res.end('ok');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const prev = config.adminWebhookUrl;
  config.adminWebhookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  try {
    const id = await publishWithPhoto(app, 'photo-author-5');
    await flagPhoto(app, id, 'photo-reporter-5');
    for (let i = 0; i < 50 && !received.some((r) => r.includes(id)); i++) await new Promise((r) => setTimeout(r, 20));
    const msg = received.map((r) => JSON.parse(r) as { content: string }).find((m) => m.content.includes(id));
    assert.ok(msg, 'llegó el aviso');
    assert.ok(!msg.content.includes('Árbol caído con foto'), 'sin el texto del aviso');
    assert.ok(!msg.content.includes(config.adminToken), 'nunca el token');
  } finally {
    config.adminWebhookUrl = prev;
    await new Promise((r) => server.close(r));
    await app.close();
  }
});

test('borrar los datos de una cuenta borra también sus denuncias de fotos', async () => {
  const app = buildApp();
  try {
    const id = await publishWithPhoto(app, 'photo-author-6');
    await flagPhoto(app, id, 'photo-reporter-6');
    const count = async () =>
      (await pool.query(`SELECT COUNT(*)::int AS n FROM incident_photo_flags WHERE incident_id = $1`, [id])).rows[0].n as number;
    assert.strictEqual(await count(), 1);
    const del = await app.inject({ method: 'DELETE', url: '/api/devices/me', headers: await devHeaders('photo-reporter-6') });
    assert.strictEqual(del.statusCode, 200, del.body);
    assert.strictEqual(await count(), 0);
  } finally {
    await app.close();
  }
});
