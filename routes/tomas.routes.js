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
                  ${LOCAL('MAX(created_at)')} AS aplicada,
                  BOOL_OR(COALESCE(notes, '') LIKE 'Conciliación toma #%') AS conciliacion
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
          aplicada: a ? {
            fecha: a.aplicada, ajustes: a.ajustes, faltante: n(a.faltante), sobrante: n(a.sobrante),
            // true = se cuadró con "Cuadrar existencia" (carga a la existencia), no es merma
            conciliacion: !!a.conciliacion,
          } : null,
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
                  cp.cost_no_tax, ${LOCAL('im.created_at')} AS fecha, im.notes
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
          conciliacion: /^Conciliación toma #/.test(a.notes || ''), nota: a.notes,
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
          // true = la existencia se cuadró con "Cuadrar existencia": son piezas aplicadas, no faltantes/sobrantes
          conciliacion: difs.some(d => d.conciliacion),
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

  // ============================================================
  // CONCILIACIÓN: cuadrar la existencia del POS con una toma ya cerrada.
  //   nueva existencia = contado en la toma
  //                    + compras recibidas DESPUÉS del cierre (inventory_movements 'compra')
  //                    − ventas netas DESPUÉS del cierre (sin canceladas, descontando devoluciones)
  // Las filas de Recepción que se agregaron a la toma después del cierre no se cuentan
  // (esas piezas ya vienen en las compras posteriores).
  //
  // GET  /api/tomas/:id/conciliacion?warehouse_id=1   → vista previa (no cambia nada)
  // POST /api/tomas/:id/conciliar  { user_id, cero_no_contados, cero_negativos }  → aplica
  // ============================================================
  router.get('/:id/conciliacion', async (req, res) => {
    try {
      const r = await calcularConciliacion(poolInv, pool, Number(req.params.id), pool);
      res.json(resumenConciliacion(r, true));
    } catch (err) {
      if (!err.status) console.error('[tomas/conciliacion]', err);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al calcular la conciliación' });
    }
  });

  router.post('/:id/conciliar', async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const userId = Number(b.user_id) || null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Un solo ajuste a la vez sobre el inventario de la organización
      await client.query('SELECT pg_advisory_xact_lock(7171, $1)', [ORG_ID]);

      const ya = await client.query(
        `SELECT 1 FROM inventory_movements WHERE reference_type = 'inventory_count' AND reference_id = $1 AND org_id = $2 LIMIT 1`,
        [id, ORG_ID]
      );
      if (ya.rows.length) throw httpErr(409, `La toma #${id} ya se aplicó a la existencia`);

      // Se recalcula dentro de la transacción (puede haber ventas desde la vista previa)
      const r = await calcularConciliacion(poolInv, pool, id, client);

      // Productos contados que no existen en el POS: se dan de alta sin precio (igual que al finalizar una toma)
      if (r.sinProducto.length) {
        for (const x of r.sinProducto) {
          const ins = await client.query(
            `INSERT INTO products (sku, name) VALUES ($1, $2) ON CONFLICT (sku) DO UPDATE SET sku = EXCLUDED.sku RETURNING id`,
            [x.sku, String(x.nombre || x.sku).slice(0, 150)]
          );
          x.product_id = ins.rows[0].id;
          r.lineas.push({ ...x, product_id: ins.rows[0].id, actual: 0, nueva: x.contado, diferencia: x.contado, contado_flag: true });
        }
      }

      const finales = [];
      for (const l of r.lineas) {
        let nueva = l.nueva;
        if (b.cero_negativos && nueva < 0) nueva = 0;
        if (nueva !== l.actual) finales.push({ ...l, nueva });
      }
      if (b.cero_no_contados) {
        for (const l of r.noContados) finales.push({ ...l, nueva: 0 });
      }

      if (finales.length) {
        const ids = finales.map(f => f.product_id);
        const whs = finales.map(f => f.warehouse_id);
        await client.query(
          `INSERT INTO organization_products (org_id, product_id, is_active)
           SELECT $1, unnest($2::int[]), TRUE ON CONFLICT (org_id, product_id) DO NOTHING`,
          [ORG_ID, [...new Set(ids)]]
        );
        await client.query(
          `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity, last_update)
           SELECT $1, w, p, q, NOW() FROM unnest($2::int[], $3::int[], $4::numeric[]) AS t(w, p, q)
           ON CONFLICT (org_id, warehouse_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity, last_update = NOW()`,
          [ORG_ID, whs, ids, finales.map(f => f.nueva)]
        );
        await client.query(
          `INSERT INTO inventory_movements
             (org_id, warehouse_id, product_id, movement_type, quantity, quantity_before, quantity_after,
              reference_type, reference_id, user_id, notes)
           SELECT $1, w, p, 'ajuste', abs(a - b), b, a, 'inventory_count', $2, $3, nt
             FROM unnest($4::int[], $5::int[], $6::numeric[], $7::numeric[], $8::text[]) AS t(w, p, b, a, nt)`,
          [ORG_ID, id, userId, whs, ids, finales.map(f => f.actual), finales.map(f => f.nueva),
           finales.map(f => f.contado == null
             ? `Conciliación toma #${id}: no contado, se pone en 0 (había ${f.actual})`
             : `Conciliación toma #${id}: contado ${f.contado} + compras ${f.compras} − ventas ${f.vendido} desde el cierre`
               + (f.nueva !== f.calculada ? ` (resultado ${f.calculada} → 0)` : ''))]
        );
      }

      await client.query('COMMIT');
      const resumen = resumenConciliacion(r, false);
      res.json({
        success: true, toma: id, ajustados: finales.length,
        no_contados_en_cero: b.cero_no_contados ? r.noContados.length : 0,
        negativos_en_cero: b.cero_negativos ? r.lineas.filter(l => l.nueva < 0).length : 0,
        productos_dados_de_alta: r.sinProducto.length,
        resumen: resumen.resumen,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (!err.status) console.error('[tomas/conciliar]', err);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al aplicar la conciliación' });
    } finally {
      client.release();
    }
  });

  return router;
};

function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// db = pool o client de comercialdb (dentro de transacción al aplicar)
async function calcularConciliacion(poolInv, _pool, id, db) {
  const c = await poolInv.query(
    `SELECT c.id, c.activa,
            to_char(COALESCE(c.fecha_fin,
              (SELECT MAX(i.fecha) FROM inventario i WHERE i.id_corrida = c.id AND NOT ${ES_RECEPCION})),
              'YYYY-MM-DD HH24:MI:SS.US') AS corte,
            ${LOCAL('COALESCE(c.fecha_fin, (SELECT MAX(i.fecha) FROM inventario i WHERE i.id_corrida = c.id AND NOT ' + ES_RECEPCION + '))')} AS corte_local
       FROM corridas c WHERE c.id = $1`,
    [id]
  );
  if (!c.rows.length) throw httpErr(404, 'Toma no encontrada');
  const t = c.rows[0];
  if (t.activa) throw httpErr(400, 'La toma sigue en curso: finalízala en lugar de conciliarla');
  if (!t.corte) throw httpErr(400, 'La toma no tiene capturas');

  // Lo contado (sin las filas de Recepción posteriores al cierre)
  const contado = await poolInv.query(
    `SELECT TRIM(i.codigo) AS codigo, i.almacen, SUM(i.cantidad) AS total,
            COALESCE(MAX(p.nombre), MAX(i.nombre)) AS nombre,
            to_char(MAX(i.fecha) FILTER (WHERE NOT ${ES_RECEPCION}), 'YYYY-MM-DD HH24:MI:SS.US') AS contado_en
       FROM inventario i LEFT JOIN productos p ON p.codigo = i.codigo
      WHERE i.id_corrida = $1 AND NOT (${ES_RECEPCION} AND i.fecha > $2::timestamp)
      GROUP BY TRIM(i.codigo), i.almacen`,
    [id, t.corte]
  );

  const whs = await db.query('SELECT id, name FROM warehouses WHERE org_id = $1', [ORG_ID]);
  const whPorNombre = new Map(whs.rows.map(w => [String(w.name).trim().toUpperCase(), w.id]));
  const whDefault = Number(process.env.INV_WAREHOUSE_DEFAULT) || 1;
  const almacenesSinEmpatar = new Set();
  const porClave = new Map(); // sku|wh → { sku, nombre, warehouse_id, contado }
  for (const r of contado.rows) {
    let wh = whPorNombre.get(String(r.almacen || '').trim().toUpperCase());
    if (!wh) { wh = whDefault; almacenesSinEmpatar.add(r.almacen); }
    const k = `${r.codigo}|${wh}`;
    const x = porClave.get(k) || { sku: r.codigo, nombre: r.nombre, warehouse_id: wh, contado: 0, contado_en: null };
    x.contado += n(r.total);
    if (r.contado_en && (!x.contado_en || r.contado_en > x.contado_en)) x.contado_en = r.contado_en;
    porClave.set(k, x);
  }

  const skus = [...new Set([...porClave.values()].map(x => x.sku))];
  const prods = await db.query(
    `SELECT p.id, p.sku, p.name, cp.cost_no_tax FROM products p
       LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = $2
      WHERE p.sku = ANY($1::varchar[])`, [skus, ORG_ID]);

  // Las ventas se descuentan desde que se CONTÓ cada producto (no desde el cierre de la toma):
  // lo vendido entre su conteo y el cierre ya no estaba en el anaquel.
  const cortePorProducto = new Map();
  const idPorSku = new Map(prods.rows.map(p => [String(p.sku).trim(), p.id]));
  for (const x of porClave.values()) {
    const pid = idPorSku.get(x.sku);
    if (!pid) continue;
    const cut = x.contado_en || t.corte;
    if (!cortePorProducto.has(pid) || cut > cortePorProducto.get(pid)) cortePorProducto.set(pid, cut);
  }

  const [ventas, compras, inv] = await Promise.all([
    db.query(
      `SELECT s.warehouse_id, sd.product_id, SUM(sd.quantity - COALESCE(sd.returned_quantity, 0)) AS qty
         FROM sales s
         JOIN sale_details sd ON sd.sale_id = s.id
         JOIN unnest($2::int[], $3::timestamp[]) AS c(pid, corte) ON c.pid = sd.product_id
        WHERE s.org_id = $1 AND NOT COALESCE(s.is_cancelled, FALSE) AND s.created_at > c.corte
        GROUP BY s.warehouse_id, sd.product_id`,
      [ORG_ID, [...cortePorProducto.keys()], [...cortePorProducto.values()]]),
    db.query(
      `SELECT warehouse_id, product_id, SUM(quantity) AS qty FROM inventory_movements
        WHERE org_id = $1 AND movement_type = 'compra' AND created_at > $2::timestamp
        GROUP BY warehouse_id, product_id`, [ORG_ID, t.corte]),
    db.query(
      `SELECT i.warehouse_id, i.product_id, i.quantity, p.sku, p.name, cp.cost_no_tax
         FROM inventory i JOIN products p ON p.id = i.product_id
         LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = i.org_id
        WHERE i.org_id = $1 FOR UPDATE OF i`, [ORG_ID]),
  ]);

  const prodPorSku = new Map(prods.rows.map(p => [String(p.sku).trim(), p]));
  const k2 = (w, p) => `${w}|${p}`;
  const mVentas = new Map(ventas.rows.map(v => [k2(v.warehouse_id, v.product_id), n(v.qty)]));
  const mCompras = new Map(compras.rows.map(v => [k2(v.warehouse_id, v.product_id), n(v.qty)]));
  const mInv = new Map(inv.rows.map(v => [k2(v.warehouse_id, v.product_id), v]));

  const lineas = [];
  const sinProducto = [];
  const contados = new Set();
  for (const x of porClave.values()) {
    const p = prodPorSku.get(x.sku);
    if (!p) { sinProducto.push({ sku: x.sku, nombre: x.nombre, warehouse_id: x.warehouse_id, contado: x.contado, compras: 0, vendido: 0, calculada: x.contado, costo: null }); continue; }
    const key = k2(x.warehouse_id, p.id);
    contados.add(key);
    const vendido = mVentas.get(key) || 0;
    const comprasQ = mCompras.get(key) || 0;
    const actual = mInv.has(key) ? n(mInv.get(key).quantity) : 0;
    const calculada = r2(x.contado + comprasQ - vendido);
    lineas.push({
      product_id: p.id, sku: x.sku, nombre: p.name || x.nombre, warehouse_id: x.warehouse_id,
      contado: r2(x.contado), compras: r2(comprasQ), vendido: r2(vendido), actual, calculada, nueva: calculada,
      diferencia: r2(calculada - actual), costo: p.cost_no_tax == null ? null : n(p.cost_no_tax),
    });
  }

  // En el POS, negativos que no se contaron en la toma
  const noContados = inv.rows
    .filter(v => n(v.quantity) < 0 && !contados.has(k2(v.warehouse_id, v.product_id)))
    .map(v => ({
      product_id: v.product_id, sku: v.sku, nombre: v.name, warehouse_id: v.warehouse_id, contado: null,
      compras: r2(mCompras.get(k2(v.warehouse_id, v.product_id)) || 0),
      vendido: r2(mVentas.get(k2(v.warehouse_id, v.product_id)) || 0),
      actual: n(v.quantity), calculada: 0, nueva: 0, diferencia: -n(v.quantity),
      costo: v.cost_no_tax == null ? null : n(v.cost_no_tax),
    }));

  return { toma: t, lineas, noContados, sinProducto, almacenesSinEmpatar: [...almacenesSinEmpatar], warehouses: whs.rows };
}

function resumenConciliacion(r, conDetalle) {
  const val = (l) => (l.costo == null ? 0 : l.diferencia * l.costo);
  const cambian = r.lineas.filter(l => l.diferencia !== 0);
  const out = {
    toma: { id: r.toma.id, corte: r.toma.corte_local },
    almacenes_sin_empatar: r.almacenesSinEmpatar,
    warehouses: r.warehouses,
    resumen: {
      productos_contados: r.lineas.length + r.sinProducto.length,
      productos_que_cambian: cambian.length,
      sin_cambio: r.lineas.length - cambian.length,
      negativos_actuales_corregidos: r.lineas.filter(l => l.actual < 0 && l.nueva >= 0).length,
      quedarian_negativos: r.lineas.filter(l => l.nueva < 0).length,
      no_contados_negativos: r.noContados.length,
      sin_producto_en_pos: r.sinProducto.length,
      piezas_suben: r2(cambian.filter(l => l.diferencia > 0).reduce((a, l) => a + l.diferencia, 0)),
      piezas_bajan: r2(-cambian.filter(l => l.diferencia < 0).reduce((a, l) => a + l.diferencia, 0)),
      valor_neto: r2(cambian.reduce((a, l) => a + val(l), 0)),
      vendido_desde_cierre: r2(r.lineas.reduce((a, l) => a + l.vendido, 0)),
      comprado_desde_cierre: r2(r.lineas.reduce((a, l) => a + l.compras, 0)),
    },
  };
  if (conDetalle) {
    const limpia = (l) => ({
      sku: l.sku, nombre: l.nombre, warehouse_id: l.warehouse_id, contado: l.contado, compras: l.compras,
      vendido: l.vendido, actual: l.actual, nueva: l.nueva, diferencia: l.diferencia, costo: l.costo,
      valor: l.costo == null ? null : r2(l.diferencia * l.costo),
    });
    out.lineas = [...r.lineas].sort((a, b) => Math.abs(b.diferencia) - Math.abs(a.diferencia)).map(limpia);
    out.no_contados = [...r.noContados].sort((a, b) => a.actual - b.actual).map(limpia);
    out.sin_producto = r.sinProducto.map(x => ({ sku: x.sku, nombre: x.nombre, contado: x.contado }));
  }
  return out;
}
