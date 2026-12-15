// routes/tomas.routes.js  (API de inventario)
// Consulta de las tomas de inventario (app AlmacenComercial) para pos-compras (Electron).
// Solo lectura: iniciar/finalizar sigue en /iniciar-corrida y /finalizar-corrida.
//
// Montaje en server.js:
//   const tomasRoutes = require('./routes/tomas.routes');
//   app.use('/api/tomas', tomasRoutes(pool, poolComercial));
//
// Las fechas de tienditabd y comercialdb se guardan en UTC; se devuelven en hora de México.

const express = require('express');

const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(v * 100) / 100;
const LOCAL = (col) =>
  `to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD"T"HH24:MI:SS')`;
// Las filas que suma Recepción llevan usuario "RECEPCIÓN - <nombre>"
const ES_RECEPCION = `(i.usuario ILIKE 'RECEPCI%')`;
const ORG_ID = Number(process.env.INV_ORG_ID) || 1;

// poolInv → tienditabd | pool → comercialdb
module.exports = function tomasRoutes(poolInv, pool) {
  const router = express.Router();

  // ============================================================
  // GET /api/tomas  → lista de tomas con totales
  // ============================================================
  router.get('/', async (_req, res) => {
    try {
      const [tomas, aplicadas] = await Promise.all([
        poolInv.query(
          `SELECT c.id, c.activa, ${LOCAL('c.fecha_inicio')} AS inicio, ${LOCAL('c.fecha_fin')} AS fin,
                  COUNT(i.id) FILTER (WHERE NOT ${ES_RECEPCION})::int AS capturas,
                  COUNT(i.id) FILTER (WHERE ${ES_RECEPCION})::int AS capturas_recepcion,
                  COUNT(DISTINCT i.codigo)::int AS productos,
                  COALESCE(SUM(i.cantidad) FILTER (WHERE NOT ${ES_RECEPCION}), 0) AS piezas_contadas,
                  COALESCE(SUM(i.cantidad) FILTER (WHERE ${ES_RECEPCION}), 0) AS piezas_recepcion,
                  COUNT(DISTINCT i.usuario) FILTER (WHERE NOT ${ES_RECEPCION})::int AS usuarios,
                  COUNT(DISTINCT i.almacen)::int AS almacenes,
                  ${LOCAL('MAX(i.fecha)')} AS ultima_captura,
                  (SELECT COUNT(*) FROM productos p WHERE p.id_corrida_alta = c.id)::int AS nuevos
             FROM corridas c
             LEFT JOIN inventario i ON i.id_corrida = c.id
            GROUP BY c.id
            ORDER BY c.id DESC`
        ),
        pool.query(
          `SELECT reference_id AS corrida_id, COUNT(*)::int AS ajustes,
                  COALESCE(SUM(quantity_after - quantity_before) FILTER (WHERE quantity_after < quantity_before), 0) AS faltante,
                  COALESCE(SUM(quantity_after - quantity_before) FILTER (WHERE quantity_after > quantity_before), 0) AS sobrante,
                  ${LOCAL('MAX(created_at)')} AS aplicada
             FROM inventory_movements
            WHERE reference_type = 'inventory_count' AND org_id = $1
            GROUP BY reference_id`,
          [ORG_ID]
        ),
      ]);
      const ap = new Map(aplicadas.rows.map(a => [Number(a.corrida_id), a]));
      res.json(tomas.rows.map(t => {
        const a = ap.get(t.id);
        return {
          id: t.id, activa: !!t.activa, inicio: t.inicio, fin: t.fin,
          capturas: t.capturas, capturas_recepcion: t.capturas_recepcion, productos: t.productos,
          piezas_contadas: n(t.piezas_contadas), piezas_recepcion: n(t.piezas_recepcion),
          usuarios: t.usuarios, almacenes: t.almacenes, ultima_captura: t.ultima_captura, nuevos: t.nuevos,
          aplicada: a ? { fecha: a.aplicada, ajustes: a.ajustes, faltante: n(a.faltante), sobrante: n(a.sobrante) } : null,
        };
      }));
    } catch (err) {
      console.error('[tomas/list]', err);
      res.status(500).json({ error: 'Error al cargar las tomas' });
    }
  });

  // ============================================================
  // GET /api/tomas/catalogos → usuarios y almacenes de la app, con su actividad
  // ============================================================
  router.get('/catalogos', async (_req, res) => {
    try {
      const [usuarios, almacenes, warehouses] = await Promise.all([
        poolInv.query(
          `SELECT u.id, u.nombre,
                  COUNT(i.id)::int AS capturas,
                  COUNT(DISTINCT i.id_corrida)::int AS tomas,
                  ${LOCAL('MAX(i.fecha)')} AS ultima_captura
             FROM usuarios_app u
             LEFT JOIN inventario i ON i.usuario = u.nombre
            GROUP BY u.id ORDER BY u.nombre`
        ),
        poolInv.query(
          `SELECT a.id, a.nombre,
                  COUNT(i.id)::int AS capturas,
                  COUNT(DISTINCT i.codigo)::int AS productos,
                  ${LOCAL('MAX(i.fecha)')} AS ultima_captura
             FROM almacenes_app a
             LEFT JOIN inventario i ON i.almacen = a.nombre
            GROUP BY a.id ORDER BY a.nombre`
        ),
        pool.query('SELECT id, name FROM warehouses WHERE org_id = $1', [ORG_ID]),
      ]);
      const whs = new Map(warehouses.rows.map(w => [String(w.name).trim().toUpperCase(), w]));
      res.json({
        usuarios: usuarios.rows,
        almacenes: almacenes.rows.map(a => {
          const w = whs.get(String(a.nombre).trim().toUpperCase());
          return { ...a, warehouse: w ? { id: w.id, name: w.name } : null };
        }),
        warehouses: warehouses.rows,
      });
    } catch (err) {
      console.error('[tomas/catalogos]', err);
      res.status(500).json({ error: 'Error al cargar usuarios y almacenes' });
    }
  });

  // ============================================================
  // GET /api/tomas/:id → detalle de una toma
  // ============================================================
  router.get('/:id', async (req, res) => {
    const id = Number(req.params.id);
    try {
      const c = await poolInv.query(
        `SELECT id, activa, ${LOCAL('fecha_inicio')} AS inicio, ${LOCAL('fecha_fin')} AS fin FROM corridas WHERE id = $1`, [id]
      );
      if (!c.rows.length) return res.status(404).json({ error: 'Toma no encontrada' });

      const [porUsuario, porAlmacen, productos, capturas, ajustes] = await Promise.all([
        poolInv.query(
          `SELECT i.usuario, ${ES_RECEPCION} AS recepcion,
                  COUNT(*)::int AS capturas, COUNT(DISTINCT i.codigo)::int AS productos,
                  COALESCE(SUM(i.cantidad), 0) AS piezas,
                  ${LOCAL('MIN(i.fecha)')} AS primera, ${LOCAL('MAX(i.fecha)')} AS ultima,
                  EXTRACT(EPOCH FROM (MAX(i.fecha) - MIN(i.fecha))) / 3600 AS horas,
                  STRING_AGG(DISTINCT i.almacen, ', ') AS almacenes
             FROM inventario i WHERE i.id_corrida = $1
            GROUP BY i.usuario, recepcion
            ORDER BY recepcion, capturas DESC`,
          [id]
        ),
        poolInv.query(
          `SELECT i.almacen, COUNT(*)::int AS capturas, COUNT(DISTINCT i.codigo)::int AS productos,
                  COALESCE(SUM(i.cantidad) FILTER (WHERE NOT ${ES_RECEPCION}), 0) AS piezas_contadas,
                  COALESCE(SUM(i.cantidad) FILTER (WHERE ${ES_RECEPCION}), 0) AS piezas_recepcion,
                  COUNT(DISTINCT i.usuario) FILTER (WHERE NOT ${ES_RECEPCION})::int AS usuarios
             FROM inventario i WHERE i.id_corrida = $1
            GROUP BY i.almacen ORDER BY i.almacen`,
          [id]
        ),
        poolInv.query(
          `SELECT i.almacen, i.codigo,
                  COALESCE(MAX(p.nombre), MAX(i.nombre)) AS nombre,
                  COALESCE(SUM(i.cantidad) FILTER (WHERE NOT ${ES_RECEPCION}), 0) AS contado,
                  COALESCE(SUM(i.cantidad) FILTER (WHERE ${ES_RECEPCION}), 0) AS recepcion,
                  COALESCE(SUM(i.cantidad), 0) AS total,
                  COUNT(*)::int AS capturas,
                  STRING_AGG(DISTINCT i.usuario, ', ') AS usuarios,
                  ${LOCAL('MAX(i.fecha)')} AS ultima,
                  BOOL_OR(p.codigo IS NULL OR p.id_corrida_alta = $1) AS nuevo
             FROM inventario i
             LEFT JOIN productos p ON p.codigo = i.codigo
            WHERE i.id_corrida = $1
            GROUP BY i.almacen, i.codigo
            ORDER BY i.almacen, nombre`,
          [id]
        ),
        poolInv.query(
          `SELECT i.id, ${LOCAL('i.fecha')} AS fecha, i.usuario, i.almacen, i.codigo, i.nombre, i.cantidad
             FROM inventario i WHERE i.id_corrida = $1
            ORDER BY i.fecha DESC, i.id DESC LIMIT 5000`,
          [id]
        ),
        // Ajustes que hizo esta toma en la existencia del punto de venta, valorizados al costo actual
        pool.query(
          `SELECT p.sku, p.name, w.name AS warehouse, im.quantity_before AS antes, im.quantity_after AS despues,
                  im.quantity_after - im.quantity_before AS diferencia,
                  cp.cost_no_tax, ${LOCAL('im.created_at')} AS fecha
             FROM inventory_movements im
             JOIN products p ON p.id = im.product_id
             LEFT JOIN warehouses w ON w.id = im.warehouse_id
             LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = im.org_id
            WHERE im.reference_type = 'inventory_count' AND im.reference_id = $1 AND im.org_id = $2
            ORDER BY (im.quantity_after - im.quantity_before) ASC, p.name`,
          [id, ORG_ID]
        ),
      ]);

      const difs = ajustes.rows.map(a => {
        const cost = a.cost_no_tax == null ? null : n(a.cost_no_tax);
        const dif = n(a.diferencia);
        return {
          sku: a.sku, name: a.name, warehouse: a.warehouse, antes: n(a.antes), despues: n(a.despues),
          diferencia: dif, costo: cost, valor: cost == null ? null : r2(dif * cost), fecha: a.fecha,
        };
      });
      const valor = (f) => r2(difs.filter(f).reduce((s, d) => s + (d.valor || 0), 0));
      const prods = productos.rows.map(p => ({
        almacen: p.almacen, codigo: p.codigo, nombre: p.nombre, contado: n(p.contado), recepcion: n(p.recepcion),
        total: n(p.total), capturas: p.capturas, usuarios: p.usuarios, ultima: p.ultima, nuevo: !!p.nuevo,
      }));

      res.json({
        toma: { ...c.rows[0], activa: !!c.rows[0].activa },
        resumen: {
          capturas: capturas.rows.filter(x => !/^RECEPCI/i.test(x.usuario || '')).length,
          productos: new Set(prods.map(p => p.codigo)).size,
          piezas_contadas: r2(prods.reduce((s, p) => s + p.contado, 0)),
          piezas_recepcion: r2(prods.reduce((s, p) => s + p.recepcion, 0)),
          nuevos: prods.filter(p => p.nuevo).length,
          repetidos: prods.filter(p => p.capturas > 1).length,
          aplicada: difs.length > 0 || !c.rows[0].activa,
          ajustes: difs.length,
          piezas_faltantes: r2(-difs.filter(d => d.diferencia < 0).reduce((s, d) => s + d.diferencia, 0)),
          piezas_sobrantes: r2(difs.filter(d => d.diferencia > 0).reduce((s, d) => s + d.diferencia, 0)),
          valor_faltante: -valor(d => d.diferencia < 0),
          valor_sobrante: valor(d => d.diferencia > 0),
          sin_costo: difs.filter(d => d.costo == null).length,
        },
        por_usuario: porUsuario.rows.map(u => {
          const horas = n(u.horas);
          return {
            usuario: u.usuario, recepcion: !!u.recepcion, capturas: u.capturas, productos: u.productos,
            piezas: n(u.piezas), primera: u.primera, ultima: u.ultima, almacenes: u.almacenes,
            capturas_por_hora: horas >= 0.25 ? r2(u.capturas / horas) : null,
          };
        }),
        por_almacen: porAlmacen.rows.map(a => ({
          almacen: a.almacen, capturas: a.capturas, productos: a.productos,
          piezas_contadas: n(a.piezas_contadas), piezas_recepcion: n(a.piezas_recepcion), usuarios: a.usuarios,
        })),
        productos: prods,
        capturas: capturas.rows.map(x => ({ ...x, cantidad: n(x.cantidad) })),
        diferencias: difs,
      });
    } catch (err) {
      console.error('[tomas/detalle]', err);
      res.status(500).json({ error: 'Error al cargar la toma' });
    }
  });

  return router;
};
