// routes/catalog.routes.js  (API de inventario)
// Gestión de productos y proveedores para pos-compras (Electron).
//
// Regla del contador: NINGÚN producto se da de alta sin proveedor.
// El precio es histórico: cada cambio agrega un registro en product_prices (nunca se sobrescribe).
//
// Montaje en server.js (junto a la de recepción):
//   const catalogRoutes = require('./routes/catalog.routes');
//   app.use('/api/catalog', catalogRoutes(poolComercial, pool));
//
// Solo usa GET y POST (el CORS de esta API solo permite esos métodos).

const express = require('express');

const TASAS_VALIDAS = [0, 16];
const WAREHOUSE_DEFAULT = 1;

const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(v * 100) / 100;
const txt = (v, max) => {
  const s = v == null ? '' : String(v).trim();
  return s ? (max ? s.slice(0, max) : s) : null;
};

// pool    → comercialdb (productos, precios, proveedores, existencia del POS)
// poolInv → tienditabd  (catálogo y toma de inventario)
module.exports = function catalogRoutes(pool, poolInv) {
  if (!poolInv) throw new Error('catalogRoutes: falta el pool de tienditabd (inventario)');
  const router = express.Router();

  // ============================================================
  // GET /api/catalog/products?org_id=1&q=texto&filtro=activos&provider_id=3&warehouse_id=1
  // filtro: activos | pendientes | sin_precio | sin_proveedor | sin_existencia | bajo_minimo | inactivos | todos
  // Devuelve { items, counts }
  // ============================================================
  router.get('/products', async (req, res) => {
    const orgId = Number(req.query.org_id) || 1;
    const warehouseId = Number(req.query.warehouse_id) || WAREHOUSE_DEFAULT;
    const q = String(req.query.q || '').trim();
    const filtro = String(req.query.filtro || 'activos');
    const providerId = Number(req.query.provider_id) || null;
    const limit = Math.min(Number(req.query.limit) || 500, 2000);

    const FILTROS = {
      activos:        'b.is_active',
      pendientes:     'b.is_active AND (b.price_with_tax IS NULL OR b.price_with_tax <= 0 OR b.providers_count = 0)',
      sin_precio:     'b.is_active AND (b.price_with_tax IS NULL OR b.price_with_tax <= 0)',
      sin_proveedor:  'b.is_active AND b.providers_count = 0',
      sin_existencia: 'b.is_active AND b.stock_pos <= 0',
      bajo_minimo:    'b.is_active AND b.stock_pos <= COALESCE(b.stock_alert_limit, 0)',
      inactivos:      'NOT b.is_active',
      todos:          'TRUE',
    };
    if (!FILTROS[filtro]) return res.status(400).json({ error: 'Filtro inválido' });

    // Base común (una fila por producto de la organización)
    const base = `
      WITH b AS (
        SELECT p.id, p.sku, p.name, p.category, p.unit_type, p.pieces_per_box, p.stock_alert_limit,
               COALESCE(op.is_active, TRUE) AS is_active,
               cp.cost_no_tax, cp.price_with_tax, cp.tax_rate, cp.profit_pct, cp.created_at AS price_updated_at,
               COALESCE(i.quantity, 0) AS stock_pos,
               (SELECT COUNT(*) FROM provider_products pp WHERE pp.product_id = p.id AND pp.org_id = op.org_id)::int AS providers_count,
               (SELECT pr.name FROM provider_products pp JOIN providers pr ON pr.id = pp.provider_id
                 WHERE pp.product_id = p.id AND pp.org_id = op.org_id
                 ORDER BY pp.is_primary DESC, pp.created_at DESC LIMIT 1) AS primary_provider,
               EXISTS (SELECT 1 FROM provider_products pp WHERE pp.product_id = p.id AND pp.org_id = op.org_id
                        AND pp.provider_id = $3) AS of_provider
          FROM products p
          JOIN organization_products op ON op.product_id = p.id AND op.org_id = $1
          LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = op.org_id
          LEFT JOIN inventory i ON i.product_id = p.id AND i.org_id = op.org_id AND i.warehouse_id = $2
      )`;

    const params = [orgId, warehouseId, providerId];
    const conds = [];
    if (q) {
      params.push(`%${q}%`);
      conds.push(`(b.name ILIKE $${params.length} OR b.sku ILIKE $${params.length} OR b.category ILIKE $${params.length})`);
    }
    if (providerId) conds.push('b.of_provider');
    const where = conds.length ? conds.join(' AND ') : 'TRUE';

    try {
      const [items, counts] = await Promise.all([
        pool.query(
          `${base}
           SELECT * FROM b
            WHERE ${FILTROS[filtro]} AND ${where}
            ORDER BY b.name ASC
            LIMIT ${limit}`,
          params
        ),
        pool.query(
          `${base}
           SELECT ${Object.entries(FILTROS).map(([k, c]) => `COUNT(*) FILTER (WHERE ${c})::int AS ${k}`).join(', ')}
             FROM b WHERE ${where}`,
          params
        ),
      ]);

      res.json({
        items: items.rows.map(r => ({
          id: r.id,
          sku: r.sku,
          name: r.name,
          category: r.category,
          unit_type: r.unit_type,
          pieces_per_box: n(r.pieces_per_box) || 1,
          stock_alert_limit: n(r.stock_alert_limit),
          is_active: r.is_active,
          cost_no_tax: r.cost_no_tax == null ? null : n(r.cost_no_tax),
          price_with_tax: r.price_with_tax == null ? null : n(r.price_with_tax),
          tax_rate: r.tax_rate == null ? null : n(r.tax_rate),
          profit_pct: r.profit_pct == null ? null : n(r.profit_pct),
          price_updated_at: r.price_updated_at,
          stock_pos: n(r.stock_pos),
          providers_count: r.providers_count,
          primary_provider: r.primary_provider,
        })),
        counts: counts.rows[0],
      });
    } catch (err) {
      console.error('[catalog/products]', err);
      res.status(500).json({ error: 'Error al cargar productos' });
    }
  });

  // ============================================================
  // GET /api/catalog/categories?org_id=1
  // ============================================================
  router.get('/categories', async (req, res) => {
    const orgId = Number(req.query.org_id) || 1;
    try {
      const { rows } = await pool.query(
        `SELECT DISTINCT TRIM(p.category) AS category
           FROM products p JOIN organization_products op ON op.product_id = p.id AND op.org_id = $1
          WHERE COALESCE(TRIM(p.category), '') <> ''
          ORDER BY 1`,
        [orgId]
      );
      res.json(rows.map(r => r.category));
    } catch (err) {
      console.error('[catalog/categories]', err);
      res.status(500).json({ error: 'Error al cargar categorías' });
    }
  });

  // ============================================================
  // GET /api/catalog/products/:sku?org_id=1&warehouse_id=1&almacen=TIENDA
  // Ficha completa. Si no existe: { exists: false, nombre_inventario }
  // ============================================================
  router.get('/products/:sku', async (req, res) => {
    const sku = String(req.params.sku || '').trim();
    const orgId = Number(req.query.org_id) || 1;
    const warehouseId = Number(req.query.warehouse_id) || WAREHOUSE_DEFAULT;
    const almacen = String(req.query.almacen || '').trim();
    try {
      const data = await fichaProducto(pool, poolInv, sku, orgId, warehouseId, almacen);
      res.json(data);
    } catch (err) {
      console.error('[catalog/product]', err);
      res.status(500).json({ error: 'Error al consultar el producto' });
    }
  });

  // ============================================================
  // POST /api/catalog/products  → ALTA (proveedor y precio obligatorios)
  // {
  //   org_id, user_id,
  //   sku, name, description, category, unit_type, pieces_per_box, stock_alert_limit,
  //   provider: { id } | { is_new: true, name, rfc },
  //   price: { unit_cost, cost_tax_rate, sale_tax_rate, price_with_tax, notes }
  // }
  // ============================================================
  router.post('/products', async (req, res) => {
    const b = req.body || {};
    const orgId = Number(b.org_id) || 1;
    const userId = b.user_id ? Number(b.user_id) : null;
    const sku = txt(b.sku, 50);
    const name = txt(b.name, 150);

    if (!sku) return res.status(400).json({ error: 'El código es obligatorio' });
    if (!name) return res.status(400).json({ error: 'El nombre es obligatorio' });
    if (!validProvider(b.provider)) return res.status(400).json({ error: 'El producto no se puede dar de alta sin proveedor' });
    const precio = validarPrecio(b.price);
    if (precio.error) return res.status(400).json({ error: precio.error });

    const client = await pool.connect();
    const invClient = await poolInv.connect();
    try {
      await client.query('BEGIN');
      await invClient.query('BEGIN');

      // ¿Ya existe el código?
      const ya = await client.query(
        `SELECT p.id, op.id AS op_id
           FROM products p
           LEFT JOIN organization_products op ON op.product_id = p.id AND op.org_id = $2
          WHERE p.sku = $1`,
        [sku, orgId]
      );
      if (ya.rows.length && ya.rows[0].op_id) {
        throw httpError(409, `El código ${sku} ya existe en el catálogo. Búscalo y edítalo.`);
      }

      const providerId = await resolverProveedor(client, orgId, b.provider);

      let productId;
      const datos = datosProducto(b);
      if (ya.rows.length) {
        // Existe en el catálogo global pero no en esta organización: se reutiliza
        productId = ya.rows[0].id;
        await client.query(
          `UPDATE products SET name = $2, description = $3, category = $4, unit_type = $5,
                  pieces_per_box = $6, stock_alert_limit = $7
            WHERE id = $1`,
          [productId, name, datos.description, datos.category, datos.unitType, datos.ppb, datos.alert]
        );
      } else {
        const ins = await client.query(
          `INSERT INTO products (sku, name, description, category, unit_type, pieces_per_box, stock_alert_limit)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [sku, name, datos.description, datos.category, datos.unitType, datos.ppb, datos.alert]
        );
        productId = ins.rows[0].id;
      }

      await client.query(
        `INSERT INTO organization_products (org_id, product_id, is_active)
         VALUES ($1, $2, TRUE)
         ON CONFLICT (org_id, product_id) DO UPDATE SET is_active = TRUE`,
        [orgId, productId]
      );

      await ligarProveedor(client, providerId, productId, orgId, true);
      await insertarPrecio(client, orgId, sku, providerId, userId, precio, precio.notes || 'Alta de producto');

      // Catálogo de Inventario (tienditabd): mismo nombre en las dos bases
      await nombreEnInventario(invClient, sku, name);

      await client.query('COMMIT');
      await invClient.query('COMMIT');
      res.json({ success: true, product_id: productId, provider_id: providerId, sku });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      await invClient.query('ROLLBACK').catch(() => {});
      responderError(res, err, '[catalog POST products]', 'Error al dar de alta el producto');
    } finally {
      client.release();
      invClient.release();
    }
  });

  // ============================================================
  // POST /api/catalog/products/:sku/update  → editar datos
  // { org_id, name, description, category, unit_type, pieces_per_box, stock_alert_limit, is_active }
  // El nombre también se actualiza en el catálogo de Inventario y en la toma actual
  // (así el reporte CSV no parte el producto en dos renglones).
  // ============================================================
  router.post('/products/:sku/update', async (req, res) => {
    const sku = String(req.params.sku || '').trim();
    const b = req.body || {};
    const orgId = Number(b.org_id) || 1;
    const name = txt(b.name, 150);
    if (!name) return res.status(400).json({ error: 'El nombre es obligatorio' });

    const client = await pool.connect();
    const invClient = await poolInv.connect();
    try {
      await client.query('BEGIN');
      await invClient.query('BEGIN');

      const p = await client.query('SELECT id, name FROM products WHERE sku = $1 FOR UPDATE', [sku]);
      if (!p.rows.length) throw httpError(404, 'Producto no encontrado');
      const productId = p.rows[0].id;
      const datos = datosProducto(b);

      await client.query(
        `UPDATE products SET name = $2, description = $3, category = $4, unit_type = $5,
                pieces_per_box = $6, stock_alert_limit = $7
          WHERE id = $1`,
        [productId, name, datos.description, datos.category, datos.unitType, datos.ppb, datos.alert]
      );

      if (typeof b.is_active === 'boolean') {
        await client.query(
          `INSERT INTO organization_products (org_id, product_id, is_active) VALUES ($1, $2, $3)
           ON CONFLICT (org_id, product_id) DO UPDATE SET is_active = EXCLUDED.is_active`,
          [orgId, productId, b.is_active]
        );
      }

      let renombrado = false;
      if (p.rows[0].name !== name) {
        await nombreEnInventario(invClient, sku, name);
        renombrado = true;
      }

      await client.query('COMMIT');
      await invClient.query('COMMIT');
      res.json({ success: true, renamed: renombrado });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      await invClient.query('ROLLBACK').catch(() => {});
      responderError(res, err, '[catalog update]', 'Error al guardar el producto');
    } finally {
      client.release();
      invClient.release();
    }
  });

  // ============================================================
  // POST /api/catalog/products/:sku/price  → nuevo precio (histórico)
  // { org_id, user_id, provider_id, unit_cost, cost_tax_rate, sale_tax_rate, price_with_tax, notes }
  // Si el proveedor aún no está ligado al producto, se liga (primario si no hay otro).
  // ============================================================
  router.post('/products/:sku/price', async (req, res) => {
    const sku = String(req.params.sku || '').trim();
    const b = req.body || {};
    const orgId = Number(b.org_id) || 1;
    const userId = b.user_id ? Number(b.user_id) : null;
    const providerId = Number(b.provider_id) || null;
    if (!providerId) return res.status(400).json({ error: 'Indica de qué proveedor es el costo' });
    const precio = validarPrecio(b);
    if (precio.error) return res.status(400).json({ error: precio.error });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const p = await client.query('SELECT id FROM products WHERE sku = $1', [sku]);
      if (!p.rows.length) throw httpError(404, 'Producto no encontrado');
      const pv = await client.query('SELECT id FROM providers WHERE id = $1 AND org_id = $2', [providerId, orgId]);
      if (!pv.rows.length) throw httpError(400, 'El proveedor no existe en esta organización');

      await client.query(
        `INSERT INTO organization_products (org_id, product_id, is_active) VALUES ($1, $2, TRUE)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [orgId, p.rows[0].id]
      );
      await ligarProveedor(client, providerId, p.rows[0].id, orgId, false);
      const row = await insertarPrecio(client, orgId, sku, providerId, userId, precio, precio.notes || 'Cambio de precio');

      await client.query('COMMIT');
      res.json({ success: true, price: row });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      responderError(res, err, '[catalog price]', 'Error al guardar el precio');
    } finally {
      client.release();
    }
  });

  // ============================================================
  // Proveedores del producto
  // POST /api/catalog/products/:sku/providers                    { org_id, provider: {id} | {is_new,name,rfc}, is_primary }
  // POST /api/catalog/products/:sku/providers/:providerId/primary { org_id }
  // POST /api/catalog/products/:sku/providers/:providerId/remove  { org_id }   (no se puede quitar el último)
  // ============================================================
  router.post('/products/:sku/providers', async (req, res) => {
    const sku = String(req.params.sku || '').trim();
    const b = req.body || {};
    const orgId = Number(b.org_id) || 1;
    if (!validProvider(b.provider)) return res.status(400).json({ error: 'Proveedor inválido' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const p = await client.query('SELECT id FROM products WHERE sku = $1', [sku]);
      if (!p.rows.length) throw httpError(404, 'Producto no encontrado');
      const providerId = await resolverProveedor(client, orgId, b.provider);
      await ligarProveedor(client, providerId, p.rows[0].id, orgId, !!b.is_primary);
      await client.query('COMMIT');
      res.json({ success: true, provider_id: providerId });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      responderError(res, err, '[catalog add provider]', 'Error al agregar el proveedor');
    } finally {
      client.release();
    }
  });

  router.post('/products/:sku/providers/:providerId/primary', async (req, res) => {
    const sku = String(req.params.sku || '').trim();
    const providerId = Number(req.params.providerId);
    const orgId = Number((req.body || {}).org_id) || 1;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const p = await client.query('SELECT id FROM products WHERE sku = $1', [sku]);
      if (!p.rows.length) throw httpError(404, 'Producto no encontrado');
      const r = await client.query(
        'SELECT 1 FROM provider_products WHERE product_id = $1 AND org_id = $2 AND provider_id = $3',
        [p.rows[0].id, orgId, providerId]
      );
      if (!r.rows.length) throw httpError(404, 'Ese proveedor no está ligado al producto');
      await client.query(
        'UPDATE provider_products SET is_primary = (provider_id = $3) WHERE product_id = $1 AND org_id = $2',
        [p.rows[0].id, orgId, providerId]
      );
      await client.query('COMMIT');
      res.json({ success: true });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      responderError(res, err, '[catalog primary]', 'Error al cambiar el proveedor principal');
    } finally {
      client.release();
    }
  });

  router.post('/products/:sku/providers/:providerId/remove', async (req, res) => {
    const sku = String(req.params.sku || '').trim();
    const providerId = Number(req.params.providerId);
    const orgId = Number((req.body || {}).org_id) || 1;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const p = await client.query('SELECT id FROM products WHERE sku = $1', [sku]);
      if (!p.rows.length) throw httpError(404, 'Producto no encontrado');
      const productId = p.rows[0].id;

      const lista = await client.query(
        'SELECT provider_id, is_primary FROM provider_products WHERE product_id = $1 AND org_id = $2 FOR UPDATE',
        [productId, orgId]
      );
      const este = lista.rows.find(r => r.provider_id === providerId);
      if (!este) throw httpError(404, 'Ese proveedor no está ligado al producto');
      if (lista.rows.length <= 1) throw httpError(400, 'El producto debe tener al menos un proveedor');

      await client.query(
        'DELETE FROM provider_products WHERE product_id = $1 AND org_id = $2 AND provider_id = $3',
        [productId, orgId, providerId]
      );
      if (este.is_primary) {
        await client.query(
          `UPDATE provider_products SET is_primary = TRUE
            WHERE id = (SELECT id FROM provider_products WHERE product_id = $1 AND org_id = $2
                         ORDER BY created_at DESC LIMIT 1)`,
          [productId, orgId]
        );
      }
      await client.query('COMMIT');
      res.json({ success: true });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      responderError(res, err, '[catalog remove provider]', 'Error al quitar el proveedor');
    } finally {
      client.release();
    }
  });

  // ============================================================
  // PROVEEDORES
  // GET  /api/catalog/providers?org_id=1&q=texto
  // GET  /api/catalog/providers/:id?org_id=1
  // POST /api/catalog/providers                 { org_id, ...datos }
  // POST /api/catalog/providers/:id/update      { org_id, ...datos }
  // No se permiten nombres ni RFC repetidos dentro de la organización.
  // ============================================================
  router.get('/providers', async (req, res) => {
    const orgId = Number(req.query.org_id) || 1;
    const q = String(req.query.q || '').trim();
    const params = [orgId];
    let cond = '';
    if (q) {
      params.push(`%${q}%`);
      cond = `AND (pr.name ILIKE $2 OR pr.rfc ILIKE $2 OR pr.business_name ILIKE $2)`;
    }
    try {
      const { rows } = await pool.query(
        `SELECT pr.*,
                (SELECT COUNT(*) FROM provider_products pp WHERE pp.provider_id = pr.id AND pp.org_id = pr.org_id)::int AS products_count,
                (SELECT COUNT(*) FROM provider_products pp
                   LEFT JOIN v_current_prices cp ON cp.org_id = pp.org_id
                        AND cp.sku = (SELECT sku FROM products WHERE id = pp.product_id)
                  WHERE pp.provider_id = pr.id AND pp.org_id = pr.org_id
                    AND (cp.price_with_tax IS NULL OR cp.price_with_tax <= 0))::int AS products_sin_precio,
                (SELECT COUNT(*) FROM purchases pu WHERE pu.provider_id = pr.id AND pu.org_id = pr.org_id)::int AS purchases_count,
                (SELECT MAX(pu.purchase_date) FROM purchases pu WHERE pu.provider_id = pr.id AND pu.org_id = pr.org_id) AS last_purchase_date,
                (SELECT COALESCE(SUM(pu.total), 0) FROM purchases pu WHERE pu.provider_id = pr.id AND pu.org_id = pr.org_id) AS total_purchased
           FROM providers pr
          WHERE pr.org_id = $1 ${cond}
          ORDER BY pr.name`,
        params
      );
      res.json(rows.map(proveedorJson));
    } catch (err) {
      console.error('[catalog/providers]', err);
      res.status(500).json({ error: 'Error al cargar proveedores' });
    }
  });

  router.get('/providers/:id', async (req, res) => {
    const id = Number(req.params.id);
    const orgId = Number(req.query.org_id) || 1;
    try {
      const pv = await pool.query('SELECT * FROM providers WHERE id = $1 AND org_id = $2', [id, orgId]);
      if (!pv.rows.length) return res.status(404).json({ error: 'Proveedor no encontrado' });

      const [productos, compras, resumen] = await Promise.all([
        pool.query(
          `SELECT p.sku, p.name, p.pieces_per_box, pp.is_primary,
                  cp.price_with_tax, cp.cost_no_tax, cp.profit_pct,
                  COALESCE(i.quantity, 0) AS stock_pos,
                  lc.unit_cost AS last_cost_no_tax, lc.purchase_date AS last_purchase_date
             FROM provider_products pp
             JOIN products p ON p.id = pp.product_id
             LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = pp.org_id
             LEFT JOIN inventory i ON i.product_id = p.id AND i.org_id = pp.org_id AND i.warehouse_id = $3
             LEFT JOIN LATERAL (
                SELECT pd.unit_cost, pu.purchase_date
                  FROM purchase_details pd JOIN purchases pu ON pu.id = pd.purchase_id
                 WHERE pd.product_id = p.id AND pu.provider_id = pp.provider_id AND pu.org_id = pp.org_id
                 ORDER BY pu.purchase_date DESC LIMIT 1
             ) lc ON TRUE
            WHERE pp.provider_id = $1 AND pp.org_id = $2
            ORDER BY p.name`,
          [id, orgId, Number(req.query.warehouse_id) || WAREHOUSE_DEFAULT]
        ),
        pool.query(
          `SELECT pu.id, pu.purchase_date, pu.purchase_type, pu.folio, pu.subtotal, pu.tax_total,
                  COALESCE(pu.total_before_discount, pu.total) AS total_before_discount,
                  pu.discount_type, pu.discount_value, COALESCE(pu.discount_amount, 0) AS discount_amount, pu.total,
                  u.name AS user_name,
                  (SELECT COUNT(*) FROM purchase_details pd WHERE pd.purchase_id = pu.id)::int AS items_count,
                  (SELECT COALESCE(SUM(pd.total_pieces), 0) FROM purchase_details pd WHERE pd.purchase_id = pu.id) AS pieces
             FROM purchases pu
             LEFT JOIN users u ON u.id = pu.user_id
            WHERE pu.provider_id = $1 AND pu.org_id = $2
            ORDER BY pu.purchase_date DESC
            LIMIT 100`,
          [id, orgId]
        ),
        pool.query(
          `SELECT COUNT(*)::int AS purchases_count, COALESCE(SUM(total), 0) AS total_purchased,
                  COALESCE(SUM(discount_amount), 0) AS total_discount, MAX(purchase_date) AS last_purchase_date
             FROM purchases WHERE provider_id = $1 AND org_id = $2`,
          [id, orgId]
        ),
      ]);

      const r = resumen.rows[0];
      res.json({
        provider: proveedorJson(pv.rows[0]),
        summary: {
          purchases_count: r.purchases_count, total_purchased: n(r.total_purchased),
          total_discount: n(r.total_discount), last_purchase_date: r.last_purchase_date,
        },
        products: productos.rows.map(x => ({
          sku: x.sku, name: x.name, pieces_per_box: n(x.pieces_per_box) || 1, is_primary: x.is_primary,
          price_with_tax: x.price_with_tax == null ? null : n(x.price_with_tax),
          cost_no_tax: x.cost_no_tax == null ? null : n(x.cost_no_tax),
          profit_pct: x.profit_pct == null ? null : n(x.profit_pct),
          stock_pos: n(x.stock_pos),
          last_cost_no_tax: x.last_cost_no_tax == null ? null : n(x.last_cost_no_tax),
          last_purchase_date: x.last_purchase_date,
        })),
        purchases: compras.rows.map(x => ({
          id: x.id, date: x.purchase_date, document_type: x.purchase_type, folio: x.folio,
          subtotal: n(x.subtotal), tax_total: n(x.tax_total), total_before_discount: n(x.total_before_discount),
          discount_type: x.discount_type, discount_value: n(x.discount_value), discount_amount: n(x.discount_amount),
          total: n(x.total), user_name: x.user_name, items_count: x.items_count, pieces: n(x.pieces),
        })),
      });
    } catch (err) {
      console.error('[catalog/provider]', err);
      res.status(500).json({ error: 'Error al consultar el proveedor' });
    }
  });

  router.post('/providers', async (req, res) => {
    const orgId = Number((req.body || {}).org_id) || 1;
    const d = datosProveedor(req.body || {});
    if (d.error) return res.status(400).json({ error: d.error });
    try {
      await revisarDuplicado(pool, orgId, d, null);
      const { rows } = await pool.query(
        `INSERT INTO providers (org_id, name, business_name, rfc, contact_phone, email, address, zip_code, tax_regime,
                                suggested_margin_type, suggested_margin_value)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [orgId, d.name, d.business_name, d.rfc, d.contact_phone, d.email, d.address, d.zip_code, d.tax_regime,
         d.margin_type, d.margin_value]
      );
      res.json({ success: true, provider: proveedorJson(rows[0]) });
    } catch (err) {
      responderError(res, err, '[catalog POST provider]', 'Error al crear el proveedor');
    }
  });

  router.post('/providers/:id/update', async (req, res) => {
    const id = Number(req.params.id);
    const orgId = Number((req.body || {}).org_id) || 1;
    const d = datosProveedor(req.body || {});
    if (d.error) return res.status(400).json({ error: d.error });
    try {
      await revisarDuplicado(pool, orgId, d, id);
      const { rows } = await pool.query(
        `UPDATE providers SET name = $3, business_name = $4, rfc = $5, contact_phone = $6, email = $7, address = $8,
                zip_code = $9, tax_regime = $10, suggested_margin_type = $11, suggested_margin_value = $12
          WHERE id = $1 AND org_id = $2 RETURNING *`,
        [id, orgId, d.name, d.business_name, d.rfc, d.contact_phone, d.email, d.address, d.zip_code, d.tax_regime,
         d.margin_type, d.margin_value]
      );
      if (!rows.length) return res.status(404).json({ error: 'Proveedor no encontrado' });
      res.json({ success: true, provider: proveedorJson(rows[0]) });
    } catch (err) {
      responderError(res, err, '[catalog update provider]', 'Error al guardar el proveedor');
    }
  });

  return router;
};

// ================= Helpers =================

// Pone el nombre en el catálogo de Inventario y en las capturas de la toma actual,
// para que el reporte CSV (agrupa por código + nombre) no parta el producto en dos renglones.
async function nombreEnInventario(invClient, sku, name) {
  const nom = String(name).toUpperCase().slice(0, 255);
  await invClient.query(
    `INSERT INTO productos (codigo, nombre) VALUES ($1, $2)
     ON CONFLICT (codigo) DO UPDATE SET nombre = EXCLUDED.nombre`,
    [sku, nom]
  );
  const corr = await invClient.query('SELECT id FROM corridas ORDER BY id DESC LIMIT 1');
  if (corr.rows.length) {
    await invClient.query(
      'UPDATE inventario SET nombre = $1 WHERE codigo::text = $2 AND id_corrida = $3',
      [nom, sku, corr.rows[0].id]
    );
  }
}

function validProvider(p) {
  return !!p && (Number(p.id) > 0 || (p.is_new && txt(p.name)));
}

function validarPrecio(p) {
  if (!p) return { error: 'Falta el precio' };
  const unitCost = n(p.unit_cost);
  const costTax = p.cost_tax_rate == null ? 16 : n(p.cost_tax_rate);
  const saleTax = p.sale_tax_rate == null ? costTax : n(p.sale_tax_rate);
  const price = n(p.price_with_tax);
  if (!(unitCost > 0)) return { error: 'El costo debe ser mayor a 0' };
  if (!(price > 0)) return { error: 'El precio de venta debe ser mayor a 0' };
  if (!TASAS_VALIDAS.includes(costTax)) return { error: 'IVA del costo inválido (0 o 16)' };
  if (!TASAS_VALIDAS.includes(saleTax)) return { error: 'IVA de venta inválido (0 o 16)' };

  // Mismas reglas que Recepción:
  // costo sin IVA = costo / (1 + IVA del costo); precio = precio FINAL (no se le suma IVA)
  const costNoTax = unitCost / (1 + costTax / 100);
  const priceNoTax = price / (1 + saleTax / 100);
  const profit = price - costNoTax;
  return {
    costNoTax: r2(costNoTax),
    priceNoTax: r2(priceNoTax),
    price: r2(price),
    saleTax,
    profit: r2(profit),
    profitPct: costNoTax > 0 ? r2((profit / costNoTax) * 100) : 0,
    notes: txt(p.notes, 500),
  };
}

function datosProducto(b) {
  return {
    description: txt(b.description),
    category: txt(b.category, 50),
    unitType: txt(b.unit_type, 20) || 'pieza',
    ppb: Math.max(parseInt(b.pieces_per_box, 10) || 1, 1),
    alert: Math.max(parseInt(b.stock_alert_limit, 10) || 0, 0),
  };
}

async function resolverProveedor(client, orgId, prov) {
  if (Number(prov.id) > 0) {
    const pv = await client.query('SELECT id FROM providers WHERE id = $1 AND org_id = $2', [Number(prov.id), orgId]);
    if (!pv.rows.length) throw httpError(400, 'El proveedor no existe en esta organización');
    return pv.rows[0].id;
  }
  const name = txt(prov.name, 150).toUpperCase();
  const ya = await client.query('SELECT id FROM providers WHERE org_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1', [orgId, name]);
  if (ya.rows.length) return ya.rows[0].id;
  const ins = await client.query(
    'INSERT INTO providers (org_id, name, rfc) VALUES ($1, $2, $3) RETURNING id',
    [orgId, name, txt(prov.rfc, 15) ? txt(prov.rfc, 15).toUpperCase() : null]
  );
  return ins.rows[0].id;
}

// Liga proveedor-producto. Si es el primero, queda como principal.
async function ligarProveedor(client, providerId, productId, orgId, forzarPrincipal) {
  await client.query(
    `INSERT INTO provider_products (provider_id, product_id, org_id, is_primary)
     VALUES ($1, $2, $3, NOT EXISTS (SELECT 1 FROM provider_products WHERE product_id = $2 AND org_id = $3 AND is_primary))
     ON CONFLICT (provider_id, product_id, org_id) DO NOTHING`,
    [providerId, productId, orgId]
  );
  if (forzarPrincipal) {
    await client.query(
      'UPDATE provider_products SET is_primary = (provider_id = $1) WHERE product_id = $2 AND org_id = $3',
      [providerId, productId, orgId]
    );
  }
}

async function insertarPrecio(client, orgId, sku, providerId, userId, p, notes) {
  const { rows } = await client.query(
    `INSERT INTO product_prices
       (org_id, sku, provider_id, cost_no_tax, price_no_tax, price_with_tax, tax_rate,
        profit, profit_pct, created_by, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id, cost_no_tax, price_with_tax, tax_rate, profit, profit_pct, created_at`,
    [orgId, sku, providerId, p.costNoTax, p.priceNoTax, p.price, p.saleTax, p.profit, p.profitPct, userId, notes]
  );
  const r = rows[0];
  return {
    id: r.id, cost_no_tax: n(r.cost_no_tax), price_with_tax: n(r.price_with_tax), tax_rate: n(r.tax_rate),
    profit: n(r.profit), profit_pct: n(r.profit_pct), created_at: r.created_at,
  };
}

async function fichaProducto(pool, poolInv, sku, orgId, warehouseId, almacen) {
  const prod = await pool.query(
    `SELECT p.id, p.sku, p.name, p.description, p.category, p.unit_type, p.pieces_per_box, p.stock_alert_limit,
            op.is_active, op.id AS op_id
       FROM products p
       LEFT JOIN organization_products op ON op.product_id = p.id AND op.org_id = $2
      WHERE p.sku = $1`,
    [sku, orgId]
  );
  const inv = await stockInventario(poolInv, sku, almacen);

  if (!prod.rows.length || !prod.rows[0].op_id) {
    const nom = await poolInv.query('SELECT nombre FROM productos WHERE codigo::text = $1 LIMIT 1', [sku]);
    return {
      exists: false,
      in_global_catalog: prod.rows.length > 0,
      sku,
      name_global: prod.rows[0] ? prod.rows[0].name : null,
      nombre_inventario: nom.rows[0] ? nom.rows[0].nombre : null,
      inventory: inv,
    };
  }
  const p = prod.rows[0];

  const [precio, provs, hist, stock, ultima] = await Promise.all([
    pool.query(
      `SELECT cost_no_tax, price_no_tax, price_with_tax, tax_rate, profit, profit_pct, created_at
         FROM v_current_prices WHERE sku = $1 AND org_id = $2`,
      [sku, orgId]
    ),
    pool.query(
      `SELECT pr.id, pr.name, pr.rfc, pp.is_primary, pp.created_at,
              COALESCE(pr.suggested_margin_type, 'pct') AS suggested_margin_type,
              COALESCE(pr.suggested_margin_value, 25)   AS suggested_margin_value,
              (SELECT pd.unit_cost FROM purchase_details pd JOIN purchases pu ON pu.id = pd.purchase_id
                WHERE pd.product_id = $1 AND pu.org_id = $2 AND pu.provider_id = pr.id
                ORDER BY pu.purchase_date DESC LIMIT 1) AS last_cost_no_tax,
              (SELECT pu.purchase_date FROM purchase_details pd JOIN purchases pu ON pu.id = pd.purchase_id
                WHERE pd.product_id = $1 AND pu.org_id = $2 AND pu.provider_id = pr.id
                ORDER BY pu.purchase_date DESC LIMIT 1) AS last_purchase_date
         FROM provider_products pp
         JOIN providers pr ON pr.id = pp.provider_id
        WHERE pp.product_id = $1 AND pp.org_id = $2
        ORDER BY pp.is_primary DESC, pr.name`,
      [p.id, orgId]
    ),
    pool.query(
      `SELECT pp.id, pp.cost_no_tax, pp.price_no_tax, pp.price_with_tax, pp.tax_rate, pp.profit, pp.profit_pct,
              pp.created_at, pp.notes, pr.name AS provider_name, u.name AS user_name
         FROM product_prices pp
         LEFT JOIN providers pr ON pr.id = pp.provider_id
         LEFT JOIN users u ON u.id = pp.created_by
        WHERE pp.sku = $1 AND pp.org_id = $2
        ORDER BY pp.created_at DESC
        LIMIT 30`,
      [sku, orgId]
    ),
    pool.query(
      'SELECT quantity FROM inventory WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3',
      [orgId, warehouseId, p.id]
    ),
    pool.query(
      `SELECT pd.unit_cost, pd.tax_rate, pu.purchase_date, pu.purchase_type, pr.name AS provider_name
         FROM purchase_details pd
         JOIN purchases pu ON pu.id = pd.purchase_id
         LEFT JOIN providers pr ON pr.id = pu.provider_id
        WHERE pd.product_id = $1 AND pu.org_id = $2
        ORDER BY pu.purchase_date DESC LIMIT 1`,
      [p.id, orgId]
    ),
  ]);

  const cp = precio.rows[0];
  const lp = ultima.rows[0];
  return {
    exists: true,
    product: {
      id: p.id, sku: p.sku, name: p.name, description: p.description, category: p.category,
      unit_type: p.unit_type || 'pieza', pieces_per_box: n(p.pieces_per_box) || 1,
      stock_alert_limit: n(p.stock_alert_limit), is_active: p.is_active !== false,
    },
    current_price: cp ? {
      cost_no_tax: n(cp.cost_no_tax), price_no_tax: n(cp.price_no_tax), price_with_tax: n(cp.price_with_tax),
      tax_rate: n(cp.tax_rate), profit: n(cp.profit), profit_pct: n(cp.profit_pct), updated_at: cp.created_at,
    } : null,
    providers: provs.rows.map(x => ({
      id: x.id, name: x.name, rfc: x.rfc, is_primary: x.is_primary,
      suggested_margin_type: x.suggested_margin_type, suggested_margin_value: n(x.suggested_margin_value),
      last_cost_no_tax: x.last_cost_no_tax == null ? null : n(x.last_cost_no_tax),
      last_purchase_date: x.last_purchase_date,
    })),
    price_history: hist.rows.map(h => ({
      id: h.id, cost_no_tax: n(h.cost_no_tax), price_no_tax: n(h.price_no_tax), price_with_tax: n(h.price_with_tax),
      tax_rate: n(h.tax_rate), profit: n(h.profit), profit_pct: n(h.profit_pct), date: h.created_at,
      notes: h.notes, provider_name: h.provider_name, user_name: h.user_name,
    })),
    last_purchase: lp ? {
      unit_cost_no_tax: n(lp.unit_cost), tax_rate: n(lp.tax_rate), date: lp.purchase_date,
      document_type: lp.purchase_type, provider_name: lp.provider_name,
    } : null,
    stock: inv.cantidad,
    inventory: inv,
    stock_pos: stock.rows[0] ? n(stock.rows[0].quantity) : 0,
  };
}

async function stockInventario(db, codigo, almacen) {
  const c = await db.query('SELECT id, activa FROM corridas ORDER BY id DESC LIMIT 1');
  if (c.rows.length === 0) return { corrida_id: null, corrida_activa: false, almacen, cantidad: 0 };
  const { id, activa } = c.rows[0];
  if (!almacen) return { corrida_id: id, corrida_activa: !!activa, almacen, cantidad: 0 };
  const s = await db.query(
    `SELECT COALESCE(SUM(cantidad), 0) AS total FROM inventario
      WHERE codigo::text = $1 AND almacen = $2 AND id_corrida = $3`,
    [codigo, almacen, id]
  );
  return { corrida_id: id, corrida_activa: !!activa, almacen, cantidad: Number(s.rows[0].total) || 0 };
}


// ----- Proveedores -----
function proveedorJson(r) {
  return {
    id: r.id, org_id: r.org_id, name: r.name, business_name: r.business_name, rfc: r.rfc,
    contact_phone: r.contact_phone, email: r.email, address: r.address, zip_code: r.zip_code, tax_regime: r.tax_regime,
    suggested_margin_type: r.suggested_margin_type || 'pct',
    suggested_margin_value: r.suggested_margin_value == null ? 25 : n(r.suggested_margin_value),
    ...(r.products_count !== undefined ? {
      products_count: r.products_count, products_sin_precio: r.products_sin_precio,
      purchases_count: r.purchases_count, last_purchase_date: r.last_purchase_date,
      total_purchased: n(r.total_purchased),
    } : {}),
  };
}

function datosProveedor(b) {
  const name = txt(b.name, 150);
  if (!name) return { error: 'El nombre es obligatorio' };
  const rfc = txt(b.rfc, 15);
  if (rfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i.test(rfc)) return { error: 'RFC inválido (12 o 13 caracteres)' };
  const email = txt(b.email, 100);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'Email inválido' };
  const zip = txt(b.zip_code, 10);
  if (zip && !/^\d{5}$/.test(zip)) return { error: 'El código postal debe tener 5 dígitos' };
  const marginType = b.suggested_margin_type === 'monto' ? 'monto' : 'pct';
  const marginValue = n(b.suggested_margin_value);
  if (marginValue < 0) return { error: 'El margen sugerido no puede ser negativo' };
  if (marginType === 'pct' && marginValue > 1000) return { error: 'Margen sugerido demasiado alto' };
  return {
    name: name.toUpperCase(), business_name: txt(b.business_name, 200), rfc: rfc ? rfc.toUpperCase() : null,
    contact_phone: txt(b.contact_phone, 20), email, address: txt(b.address), zip_code: zip,
    tax_regime: txt(b.tax_regime, 100), margin_type: marginType, margin_value: r2(marginValue),
  };
}

async function revisarDuplicado(pool, orgId, d, excluirId) {
  const { rows } = await pool.query(
    `SELECT id, name, rfc FROM providers
      WHERE org_id = $1 AND id <> COALESCE($4, -1)
        AND (UPPER(TRIM(name)) = $2 OR ($3::text IS NOT NULL AND UPPER(rfc) = $3))
      LIMIT 1`,
    [orgId, d.name, d.rfc, excluirId]
  );
  if (rows.length) {
    const r = rows[0];
    throw httpError(409, r.name.toUpperCase().trim() === d.name
      ? `Ya existe un proveedor con el nombre ${r.name}`
      : `El RFC ${d.rfc} ya está registrado con ${r.name}`);
  }
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function responderError(res, err, tag, generico) {
  if (!err.status) console.error(tag, err);
  if (err.code === '23505') return res.status(409).json({ error: 'Ese código ya existe' });
  res.status(err.status || 500).json({ error: err.status ? err.message : generico });
}
