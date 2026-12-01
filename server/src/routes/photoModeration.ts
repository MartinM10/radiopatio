import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config';
import { pool } from '../db';
import { isAdmin } from '../lib/admin';
import { authenticateWrite } from '../lib/device';
import { notifyAdmin } from '../lib/episodes';
import { liveSql } from '../lib/lifetime';

/**
 * Moderación de la FOTO de un aviso, separada de la del aviso:
 *  - POST /api/incidents/:id/photo/flag        un vecino denuncia la foto.
 *  - GET  /api/admin/incidents/:id/photo       el moderador la ve aunque esté oculta.
 *  - POST /api/admin/incidents/:id/photo       el moderador la borra o la restaura.
 *
 * Con config.photoFlagsBeforeHide denuncias (1 por defecto) la foto deja de
 * servirse en el acto: retirar rápido lo que se denuncia es lo que exige el
 * Reglamento de Servicios Digitales a quien aloja contenido de terceros, y una
 * foto oculta por error cuesta poco (el aviso sigue visible y se restaura).
 */
const decisionSchema = z.object({
  action: z.enum(['remove', 'restore']),
  reason: z.string().max(280).optional(),
});

const unauthorized = { error: 'UNAUTHORIZED', message: 'Falta o es inválido el x-admin-token.' };

export async function photoModerationRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>('/api/incidents/:id/photo/flag', async (req, reply) => {
    const auth = await authenticateWrite(req, reply);
    if (!auth) return reply;
    const { id } = req.params;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<{ device_hash: string; has_photo: boolean; photo_hidden: boolean; category: string; municipality: string | null }>(
        `SELECT device_hash, (photo IS NOT NULL) AS has_photo, photo_hidden, category, municipality
         FROM incidents WHERE id = $1 AND ${liveSql()} FOR UPDATE`,
        [id],
      );
      const inc = found.rows[0];
      if (!inc || !inc.has_photo) {
        await client.query('ROLLBACK');
        return reply.status(404).send({ error: 'PHOTO_NOT_FOUND', message: 'Este aviso no tiene foto.' });
      }
      if (inc.device_hash === auth.deviceHash) {
        await client.query('ROLLBACK');
        return reply.status(403).send({ error: 'AUTHOR_CANNOT_FLAG', message: 'Es tu propia foto.' });
      }

      const ins = await client.query(
        `INSERT INTO incident_photo_flags (incident_id, device_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, auth.deviceHash],
      );
      if ((ins.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return { data: { flagged: true, alreadyFlagged: true, hidden: inc.photo_hidden } };
      }

      const count = await client.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM incident_photo_flags WHERE incident_id = $1`, [id]);
      const n = count.rows[0].n;
      let hiddenNow = false;
      if (!inc.photo_hidden && n >= config.photoFlagsBeforeHide) {
        await client.query(`UPDATE incidents SET photo_hidden = TRUE WHERE id = $1`, [id]);
        await client.query(
          `INSERT INTO moderation_log (incident_id, action, actor, reason) VALUES ($1, 'photo-auto-hide', 'sistema', $2)`,
          [id, `${n} denuncia${n === 1 ? '' : 's'} de la foto`],
        );
        hiddenNow = true;
      }
      await client.query('COMMIT');

      if (hiddenNow) {
        // Sin texto ni foto del aviso en el mensaje: solo lo justo para ir a revisarlo.
        void notifyAdmin(
          `Radio Patio: foto ocultada por denuncia (aviso ${id}, ${inc.category}${inc.municipality ? `, ${inc.municipality}` : ''}). Revísala: GET /api/admin/incidents/${id}/photo y decide con POST /api/admin/incidents/${id}/photo {"action":"remove"|"restore"}.`,
        );
      }
      return { data: { flagged: true, alreadyFlagged: false, hidden: inc.photo_hidden || hiddenNow } };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });

  app.get<{ Params: { id: string } }>('/api/admin/incidents/:id/photo', async (req, reply) => {
    if (!isAdmin(req)) return reply.status(401).send(unauthorized);
    const res = await pool.query<{ photo: Buffer | null; photo_mime: string | null }>(
      `SELECT photo, photo_mime FROM incidents WHERE id = $1`,
      [req.params.id],
    );
    if (res.rowCount === 0 || !res.rows[0].photo) {
      return reply.status(404).send({ error: 'PHOTO_NOT_FOUND', message: 'Este aviso no tiene foto.' });
    }
    reply.header('Cache-Control', 'no-store');
    reply.type(res.rows[0].photo_mime ?? 'image/jpeg');
    return reply.send(res.rows[0].photo);
  });

  app.post<{ Params: { id: string } }>('/api/admin/incidents/:id/photo', async (req, reply) => {
    if (!isAdmin(req)) return reply.status(401).send(unauthorized);
    const parsed = decisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'VALIDATION_ERROR', details: parsed.error.format() });
    }
    const { action, reason } = parsed.data;
    const { id } = req.params;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<{ has_photo: boolean }>(
        `SELECT (photo IS NOT NULL) AS has_photo FROM incidents WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (found.rowCount === 0 || !found.rows[0].has_photo) {
        await client.query('ROLLBACK');
        return reply.status(404).send({ error: 'PHOTO_NOT_FOUND', message: 'Este aviso no tiene foto.' });
      }
      if (action === 'remove') {
        // Borrado de verdad: los bytes dejan de existir; el aviso sigue.
        await client.query(`UPDATE incidents SET photo = NULL, photo_mime = NULL, photo_hidden = FALSE WHERE id = $1`, [id]);
        await client.query(`DELETE FROM incident_photo_flags WHERE incident_id = $1`, [id]);
      } else {
        // Las denuncias se conservan: quien ya la denunció no puede volver a ocultarla.
        await client.query(`UPDATE incidents SET photo_hidden = FALSE WHERE id = $1`, [id]);
      }
      await client.query(
        `INSERT INTO moderation_log (incident_id, action, actor, reason) VALUES ($1, $2, 'admin', $3)`,
        [id, `photo-${action}`, reason ?? null],
      );
      await client.query('COMMIT');
      return { data: { id, photo: action === 'remove' ? 'removed' : 'restored' } };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}
