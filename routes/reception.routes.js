// routes/reception.routes.js  (API de inventario)
// Recepción de compras desde la app móvil.
//
// Montaje en index.js / server.js:
//   const receptionRoutes = require('./routes/reception.routes');
//   app.use('/api/reception', receptionRoutes(poolComercial, pool));

const express = require('express');

// ---- Convenciones (ajústalas si pos-compras usa otras) ----
const MOVEMENT_TYPE  = 'compra';     // inventory_movements.movement_type (igual que POST /api/purchases de pos-api)
const REFERENCE_TYPE = 'purchase';   // inventory_movements.reference_type
const PROFIT_BASE    = 'cost';       // 'cost' = margen sobre costo | 'price' = margen sobre venta
const TASAS_VALIDAS  = [0, 16];

const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(v * 100) / 100;
const r4 = (v) => Math.round(v * 10000) / 10000;

// pool    → comercialdb (productos, proveedores, compras, precios)
// poolInv → tienditabd  (toma de inventario: la existencia OFICIAL)
module.exports = function receptionRoutes(pool, poolInv) {
  if (!poolInv) throw new Error('receptionRoutes: falta el pool de tienditabd (inventario)');
  const router = express.Router();

  // ============================================================
  // GET /api/reception/providers?org_id=1&q=texto
  // Lista de proveedores (para el buscador por nombre)
  // ============================================================
  router.get('/providers', async (req, res) => {
    const orgId = Number(req.query.org_id) || 1;
    const q = (req.query.q || '').trim();
    try {
      const params = [orgId];
      let where = 'org_id = $1';
      if (q) { params.push(`%${q}%`); where += ` AND name ILIKE $2`; }
      const { rows } = await pool.query(
        `SELECT id, name, rfc, business_name,
                COALESCE(suggested_margin_type, 'pct')  AS suggested_margin_type,
                COALESCE(suggested_margin_value, 25)    AS suggested_margin_value
           FROM providers
          WHERE ${where}
          ORDER BY name ASC
          LIMIT 200`,
        params
      );
      res.json(rows.map(p => ({ ...p, suggested_margin_value: n(p.suggested_margin_value) })));
    } catch (err) {
      console.error('[reception/providers]', err);
      res.status(500).json({ error: 'Error al cargar proveedores' });
    }
  });

  // ============================================================
  // GET /api/reception/product/:sku?org_id=1&warehouse_id=1&almacen=NOMBRE
  // Producto + precio actual + proveedores + última compra + historial
  // + existencia OFICIAL (suma de la pestaña Inventario en la toma más reciente)
  // ============================================================
  router.get('/product/:sku', async (req, res) => {
    const sku = String(req.params.sku || '').trim();
    const orgId = Number(req.query.org_id) || 1;
    const warehouseId = Number(req.query.warehouse_id) || 1;
    const almacen = String(req.query.almacen || '').trim();
    if (!sku) return res.status(400).json({ error: 'SKU requerido' });

    try {
      const prod = await pool.query(
        `SELECT id, sku, name, pieces_per_box, unit_type, category
           FROM products WHERE sku = $1`,
        [sku]
      );
      const inv = await stockInventario(poolInv, sku, almacen);

      if (prod.rows.length === 0) {
        // No está en comercialdb: si existe en el catálogo de Inventario, devolvemos su nombre
        const nom = await poolInv.query('SELECT nombre FROM productos WHERE codigo::text = $1 LIMIT 1', [sku]);
        return res.json({ exists: false, sku, nombre_inventario: nom.rows[0] ? nom.rows[0].nombre : null, inventory: inv });
      }

      const p = prod.rows[0];

      const [precio, provs, ultima, historial, stock] = await Promise.all([
        pool.query(
          `SELECT cost_no_tax, price_no_tax, price_with_tax, tax_rate, profit, profit_pct, created_at
             FROM v_current_prices WHERE sku = $1 AND org_id = $2`,
          [sku, orgId]
        ),
        pool.query(
          `SELECT pr.id, pr.name, pr.rfc, pp.is_primary,
                  COALESCE(pr.suggested_margin_type, 'pct') AS suggested_margin_type,
                  COALESCE(pr.suggested_margin_value, 25)   AS suggested_margin_value
             FROM provider_products pp
             JOIN providers pr ON pr.id = pp.provider_id
            WHERE pp.product_id = $1 AND pp.org_id = $2
            ORDER BY pp.is_primary DESC, pp.created_at DESC`,
          [p.id, orgId]
        ),
        pool.query(
          `SELECT pd.unit_cost, pd.tax_rate, pd.has_tax, pd.pieces_per_box, pd.total_pieces,
                  pu.purchase_date, pu.purchase_type, pr.name AS provider_name
             FROM purchase_details pd
             JOIN purchases pu ON pu.id = pd.purchase_id
             LEFT JOIN providers pr ON pr.id = pu.provider_id
            WHERE pd.product_id = $1 AND pu.org_id = $2
            ORDER BY pu.purchase_date DESC
            LIMIT 1`,
          [p.id, orgId]
        ),
        pool.query(
          `SELECT cost_no_tax, price_with_tax, tax_rate, profit_pct, created_at
             FROM product_prices
            WHERE sku = $1 AND org_id = $2
            ORDER BY created_at DESC
            LIMIT 5`,
          [sku, orgId]
        ),
        pool.query(
          `SELECT quantity FROM inventory
            WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3`,
          [orgId, warehouseId, p.id]
        ),
      ]);

      const cp = precio.rows[0];
      const lp = ultima.rows[0];

      res.json({
        exists: true,
        product: {
          id: p.id,
          sku: p.sku,
          name: p.name,
          pieces_per_box: n(p.pieces_per_box) || 1,
          unit_type: p.unit_type,
          category: p.category,
        },
        current_price: cp ? {
          cost_no_tax: n(cp.cost_no_tax),
          price_no_tax: n(cp.price_no_tax),
          price_with_tax: n(cp.price_with_tax),
          tax_rate: n(cp.tax_rate),
          profit: n(cp.profit),
          profit_pct: n(cp.profit_pct),
          updated_at: cp.created_at,
        } : null,
        providers: provs.rows.map(x => ({
          id: x.id, name: x.name, rfc: x.rfc, is_primary: x.is_primary,
          suggested_margin_type: x.suggested_margin_type,
          suggested_margin_value: n(x.suggested_margin_value),
        })),
        last_purchase: lp ? {
          unit_cost_no_tax: n(lp.unit_cost),
          tax_rate: n(lp.tax_rate),
          has_tax: lp.has_tax,
          pieces_per_box: n(lp.pieces_per_box),
          date: lp.purchase_date,
          document_type: lp.purchase_type,
          provider_name: lp.provider_name,
        } : null,
        price_history: historial.rows.map(h => ({
          cost_no_tax: n(h.cost_no_tax),
          price_with_tax: n(h.price_with_tax),
          tax_rate: n(h.tax_rate),
          profit_pct: n(h.profit_pct),
          date: h.created_at,
        })),
        stock: inv.cantidad,                                        // existencia OFICIAL (pestaña Inventario)
        inventory: inv,                                             // { corrida_id, corrida_activa, almacen, cantidad }
        stock_pos: stock.rows[0] ? n(stock.rows[0].quantity) : 0,  // existencia de comercialdb (informativa)
      });
    } catch (err) {
      console.error('[reception/product]', err);
      res.status(500).json({ error: 'Error al consultar el producto' });
    }
  });

  // ============================================================
  // POST /api/reception
  // Registra la recepción completa en UNA transacción.
  //
  // Body:
  // {
  //   org_id, warehouse_id, user_id,
  //   almacen: 'NOMBRE',      // almacén de la pestaña Inventario (almacenes_app.nombre)
  //   usuario: 'NOMBRE',      // usuario de la pestaña Inventario (usuarios_app.nombre)
  //   provider: { id } | { is_new: true, name, rfc },
  //   document_type: 'factura' | 'remision',
  //   document_ref: 'A-123' | null,
  //   discount: { type: 'pct' | 'monto', value: 10 } | null,   // descuento sobre el total de la compra
  //   notes: null,
  //   items: [{
  //     sku, name, is_new,
  //     quantity,            // total de piezas
  //     boxes, pieces_per_box,
  //     tax_rate,            // IVA del COSTO: 0 | 16 (en remisión siempre 0)
  //     sale_tax_rate,       // IVA del producto en la VENTA: 0 | 16 (si falta, se usa tax_rate)
  //     unit_cost,           // costo por pieza TAL COMO LO COBRA el proveedor (con IVA si tax_rate > 0)
  //     price_with_tax       // PRECIO FINAL de venta por pieza (lo que se cobra en caja; NO se le suma IVA)
  //   }]
  // }
  // ============================================================
  router.post('/', async (req, res) => {
    const b = req.body || {};
    const orgId = Number(b.org_id) || 1;
    const warehouseId = Number(b.warehouse_id) || 1;
    const userId = b.user_id ? Number(b.user_id) : null;
    const almacen = String(b.almacen || '').trim();
    const usuarioInv = `RECEPCIÓN - ${String(b.usuario || 'APP').trim()}`;
    const docType = b.document_type;
    const items = Array.isArray(b.items) ? b.items : [];

    // ---------- Validación ----------
    if (!['factura', 'remision'].includes(docType))
      return res.status(400).json({ error: 'document_type debe ser factura o remision' });
    if (!b.provider || (!b.provider.id && !(b.provider.is_new && String(b.provider.name || '').trim())))
      return res.status(400).json({ error: 'Proveedor inválido' });
    if (items.length === 0)
      return res.status(400).json({ error: 'La recepción no tiene productos' });
    if (!almacen)
      return res.status(400).json({ error: 'Falta el almacén' });

    const skus = new Set();
    const lineas = [];
    for (const [i, it] of items.entries()) {
      const sku = String(it.sku || '').trim();
      const qty = parseInt(it.quantity, 10);
      const unitCost = n(it.unit_cost);
      const price = n(it.price_with_tax);
      // IVA del costo: factura → el indicado (16 por defecto); remisión → 0
      const tasa = docType === 'remision' ? 0 : (it.tax_rate == null ? 16 : n(it.tax_rate));
      // IVA del producto al venderlo (en remisión puede ser 16)
      const tasaVenta = it.sale_tax_rate == null ? tasa : n(it.sale_tax_rate);

      if (!sku) return res.status(400).json({ error: `Producto ${i + 1}: SKU vacío` });
      if (skus.has(sku)) return res.status(400).json({ error: `SKU repetido: ${sku}` });
      skus.add(sku);
      if (!(qty > 0)) return res.status(400).json({ error: `${sku}: cantidad inválida` });
      if (!(unitCost > 0)) return res.status(400).json({ error: `${sku}: costo inválido` });
      if (!(price > 0)) return res.status(400).json({ error: `${sku}: precio de venta inválido` });
      if (!TASAS_VALIDAS.includes(tasa)) return res.status(400).json({ error: `${sku}: tasa de IVA inválida` });
      if (!TASAS_VALIDAS.includes(tasaVenta)) return res.status(400).json({ error: `${sku}: tasa de IVA de venta inválida` });

      // El servidor recalcula todo; no confía en los montos del cliente
      // - El IVA solo se descuenta del COSTO (factura con IVA).
      // - El precio de venta es el precio final: se guarda tal cual en price_with_tax (lo que cobra el POS).
      //   price_no_tax es solo el desglose informativo para facturación.
      // - Utilidad = precio de venta − costo sin IVA.
      const costNoTax = unitCost / (1 + tasa / 100);
      const priceNoTax = price / (1 + tasaVenta / 100);
      const profit = price - costNoTax;
      const base = PROFIT_BASE === 'price' ? price : costNoTax;
      const boxes = parseInt(it.boxes, 10) || 0;
      const ppb = parseInt(it.pieces_per_box, 10) || 1;

      lineas.push({
        sku,
        name: String(it.name || '').trim(),
        isNew: !!it.is_new,
        qty, boxes, ppb,
        loosePieces: boxes > 0 ? Math.max(qty - boxes * ppb, 0) : qty,
        tasa,
        tasaVenta,
        costNoTax: r4(costNoTax),
        boxCostNoTax: boxes > 0 ? r2(costNoTax * ppb) : null,
        subtotal: r2(costNoTax * qty),
        subtotalWithTax: r2(unitCost * qty),
        priceWithTax: r2(price),
        priceNoTax: r2(priceNoTax),
        profit: r2(profit),
        profitPct: base > 0 ? r2((profit / base) * 100) : 0,
      });
    }

    const subtotal = r2(lineas.reduce((a, l) => a + l.subtotal, 0));
    const totalBruto = r2(lineas.reduce((a, l) => a + l.subtotalWithTax, 0));
    const taxTotal = r2(totalBruto - subtotal);

    // ✅ NUEVO: descuento sobre el total de la compra (lo que se paga al proveedor)
    let discountType = null, discountValue = 0, discountAmount = 0;
    if (b.discount && n(b.discount.value) > 0) {
      discountType = b.discount.type === 'monto' ? 'monto' : 'pct';
      discountValue = r2(n(b.discount.value));
      if (discountType === 'pct' && discountValue > 100)
        return res.status(400).json({ error: 'El descuento no puede ser mayor a 100%' });
      discountAmount = discountType === 'pct'
        ? r2(totalBruto * discountValue / 100)
        : Math.min(discountValue, totalBruto);
    }
    const total = r2(totalBruto - discountAmount);

    const client = await pool.connect();
    const invClient = await poolInv.connect();
    try {
      await client.query('BEGIN');
      await invClient.query('BEGIN');

      // Toma de inventario más reciente (activa o la última cerrada): ahí vive la existencia oficial
      const corr = await invClient.query('SELECT id FROM corridas ORDER BY id DESC LIMIT 1');
      if (corr.rows.length === 0)
        throw httpError(409, 'No hay ninguna toma de inventario registrada. Inicia una en la pestaña Inventario.');
      const corridaId = corr.rows[0].id;

      // ---------- 1. Proveedor ----------
      let providerId;
      if (b.provider.id) {
        const pv = await client.query('SELECT id FROM providers WHERE id = $1 AND org_id = $2', [b.provider.id, orgId]);
        if (pv.rows.length === 0) throw httpError(400, 'El proveedor no existe en esta organización');
        providerId = pv.rows[0].id;
      } else {
        const name = String(b.provider.name).trim();
        const ya = await client.query('SELECT id FROM providers WHERE org_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1', [orgId, name]);
        if (ya.rows.length) {
          providerId = ya.rows[0].id;
        } else {
          const ins = await client.query(
            `INSERT INTO providers (org_id, name, rfc) VALUES ($1, $2, $3) RETURNING id`,
            [orgId, name, b.provider.rfc ? String(b.provider.rfc).trim().toUpperCase() : null]
          );
          providerId = ins.rows[0].id;
        }
      }

      // ---------- 2. Cabecera de la compra ----------
      const pur = await client.query(
        `INSERT INTO purchases (org_id, provider_id, warehouse_id, total, subtotal, tax_total,
                                purchase_type, folio, notes, user_id,
                                total_before_discount, discount_type, discount_value, discount_amount)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id, purchase_date`,
        [orgId, providerId, warehouseId, total, subtotal, taxTotal, docType,
         b.document_ref ? String(b.document_ref).trim() : null,
         b.notes || 'Recepción desde app móvil', userId,
         totalBruto, discountType, discountValue, discountAmount]
      );
      const purchaseId = pur.rows[0].id;

      // ---------- 3. Detalle ----------
      const resultado = [];
      for (const l of lineas) {
        // 3a. Producto (lo crea si no existe)
        let productId;
        const pr = await client.query('SELECT id, pieces_per_box FROM products WHERE sku = $1', [l.sku]);
        if (pr.rows.length) {
          productId = pr.rows[0].id;
          if (l.boxes > 0 && l.ppb > 1 && n(pr.rows[0].pieces_per_box) !== l.ppb) {
            await client.query('UPDATE products SET pieces_per_box = $1 WHERE id = $2', [l.ppb, productId]);
          }
        } else {
          if (!l.name) throw httpError(400, `${l.sku}: falta el nombre del producto nuevo`);
          const ins = await client.query(
            `INSERT INTO products (sku, name, pieces_per_box) VALUES ($1, $2, $3) RETURNING id`,
            [l.sku, l.name, l.ppb]
          );
          productId = ins.rows[0].id;
        }

        // 3b. Activarlo en la organización (sin esto no aparece en v_products_full / POS)
        await client.query(
          `INSERT INTO organization_products (org_id, product_id, is_active)
           VALUES ($1, $2, TRUE)
           ON CONFLICT (org_id, product_id) DO UPDATE SET is_active = TRUE`,
          [orgId, productId]
        );

        // 3c. Detalle de compra (montos SIN IVA + subtotal con IVA)
        await client.query(
          `INSERT INTO purchase_details
             (purchase_id, product_id, pieces, boxes, pieces_per_box, total_pieces,
              unit_cost, box_cost, subtotal, tax_rate, has_tax, subtotal_with_tax)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [purchaseId, productId, l.loosePieces, l.boxes, l.ppb, l.qty,
           r2(l.costNoTax), l.boxCostNoTax, l.subtotal, l.tasa, l.tasa > 0, l.subtotalWithTax]
        );

        // 3d. Precio histórico (cada recepción agrega un registro)
        await client.query(
          `INSERT INTO product_prices
             (org_id, sku, provider_id, cost_no_tax, price_no_tax, price_with_tax, tax_rate,
              profit, profit_pct, created_by, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [orgId, l.sku, providerId, r2(l.costNoTax), l.priceNoTax, l.priceWithTax, l.tasaVenta,
           l.profit, l.profitPct, userId, `Recepción compra #${purchaseId}`]
        );

        // 3e. Relación proveedor-producto (primario si el producto aún no tiene)
        await client.query(
          `INSERT INTO provider_products (provider_id, product_id, org_id, is_primary)
           VALUES ($1, $2, $3,
                   NOT EXISTS (SELECT 1 FROM provider_products
                                WHERE product_id = $2 AND org_id = $3 AND is_primary))
           ON CONFLICT (provider_id, product_id, org_id) DO NOTHING`,
          [providerId, productId, orgId]
        );

        // 3f. Existencia (bloquea la fila para evitar carreras con ventas)
        const inv = await client.query(
          `SELECT quantity FROM inventory
            WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3
            FOR UPDATE`,
          [orgId, warehouseId, productId]
        );
        const before = inv.rows.length ? n(inv.rows[0].quantity) : 0;
        const after = before + l.qty;
        if (inv.rows.length) {
          await client.query(
            `UPDATE inventory SET quantity = $1, last_update = NOW()
              WHERE org_id = $2 AND warehouse_id = $3 AND product_id = $4`,
            [after, orgId, warehouseId, productId]
          );
        } else {
          await client.query(
            `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity, last_update)
             VALUES ($1, $2, $3, $4, NOW())`,
            [orgId, warehouseId, productId, after]
          );
        }

        // 3g. Kardex
        await client.query(
          `INSERT INTO inventory_movements
             (org_id, warehouse_id, product_id, movement_type, quantity,
              quantity_before, quantity_after, reference_type, reference_id,
              unit_cost, user_id, notes, unit_type)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pieza')`,
          [orgId, warehouseId, productId, MOVEMENT_TYPE, l.qty, before, after,
           REFERENCE_TYPE, purchaseId, r2(l.costNoTax), userId,
           `${docType === 'factura' ? 'Factura' : 'Remisión'} ${b.document_ref || ''}`.trim()]
        );

        // 3h. EXISTENCIA OFICIAL: se suma en la toma de inventario (tienditabd)
        const invAntes = await invClient.query(
          `SELECT COALESCE(SUM(cantidad), 0) AS total FROM inventario
            WHERE codigo::text = $1 AND almacen = $2 AND id_corrida = $3`,
          [l.sku, almacen, corridaId]
        );
        // Mismo nombre que ya usa la toma de inventario (el reporte CSV agrupa por código + nombre)
        const nomInv = await invClient.query(
          `SELECT COALESCE(
             (SELECT nombre FROM inventario WHERE codigo::text = $1 ORDER BY fecha DESC NULLS LAST LIMIT 1),
             (SELECT nombre FROM productos  WHERE codigo::text = $1 LIMIT 1)
           ) AS nombre`,
          [l.sku]
        );
        const productName = nomInv.rows[0].nombre
          || l.name
          || (await client.query('SELECT name FROM products WHERE id = $1', [productId])).rows[0].name;
        // ✅ NUEVO: el producto también queda en el catálogo de Inventario (tienditabd.productos)
        //    para que en las tomas de inventario ya se reconozca. Si ya existe, no se toca.
        await invClient.query(
          `INSERT INTO productos (codigo, nombre) VALUES ($1, $2)
           ON CONFLICT (codigo) DO NOTHING`,
          [l.sku, productName]
        );

        await invClient.query(
          `INSERT INTO inventario (codigo, nombre, cantidad, almacen, usuario, id_corrida)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [l.sku, productName, l.qty, almacen, usuarioInv, corridaId]
        );
        const invDespues = n(invAntes.rows[0].total) + l.qty;

        resultado.push({ sku: l.sku, product_id: productId, quantity: l.qty, stock_after: invDespues, stock_pos_after: after });
      }

      await client.query('COMMIT');
      await invClient.query('COMMIT');
      res.json({
        success: true,
        purchase_id: purchaseId,
        corrida_id: corridaId,
        provider_id: providerId,
        subtotal, tax_total: taxTotal,
        total_before_discount: totalBruto,
        discount_type: discountType, discount_value: discountValue, discount_amount: discountAmount,
        total,
        items: resultado,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      await invClient.query('ROLLBACK').catch(() => {});
      console.error('[reception POST]', err);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al registrar la recepción' });
    } finally {
      client.release();
      invClient.release();
    }
  });

  // ============================================================
  // ✅ NUEVO: Sincronizar catálogos (una vez, o cuando quieras)
  //
  // GET  /api/reception/sync-catalogo?org_id=1  → solo REVISA (no cambia nada)
  // POST /api/reception/sync-catalogo?org_id=1  → copia a tienditabd.productos los productos
  //                                                de comercialdb que Inventario aún no conoce
  // ============================================================
  async function compararCatalogos(orgId) {
    const comercial = await pool.query(
      `SELECT p.sku, p.name
         FROM products p
         JOIN organization_products op ON op.product_id = p.id AND op.org_id = $1 AND op.is_active = TRUE`,
      [orgId]
    );
    const inv = await poolInv.query('SELECT codigo, nombre FROM productos');
    const enInventario = new Set(inv.rows.map(r => String(r.codigo).trim()));
    const enComercial = new Set(comercial.rows.map(r => String(r.sku).trim()));

    const faltanEnInventario = comercial.rows.filter(r => !enInventario.has(String(r.sku).trim()));
    const soloEnInventario = inv.rows.filter(r => !enComercial.has(String(r.codigo).trim()));
    return { faltanEnInventario, soloEnInventario };
  }

  router.get('/sync-catalogo', async (req, res) => {
    const orgId = Number(req.query.org_id) || 1;
    try {
      const { faltanEnInventario, soloEnInventario } = await compararCatalogos(orgId);
      res.json({
        faltan_en_inventario: faltanEnInventario.length,
        solo_en_inventario: soloEnInventario.length,
        // muestra para revisar
        ejemplo_faltan_en_inventario: faltanEnInventario.slice(0, 50).map(r => ({ codigo: r.sku, nombre: r.name })),
        ejemplo_solo_en_inventario: soloEnInventario.slice(0, 50),
      });
    } catch (err) {
      console.error('[sync-catalogo GET]', err);
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/sync-catalogo', async (req, res) => {
    const orgId = Number(req.query.org_id || (req.body && req.body.org_id)) || 1;
    try {
      const { faltanEnInventario, soloEnInventario } = await compararCatalogos(orgId);
      let insertados = 0;
      if (faltanEnInventario.length) {
        const r = await poolInv.query(
          `INSERT INTO productos (codigo, nombre)
           SELECT * FROM unnest($1::varchar[], $2::varchar[])
           ON CONFLICT (codigo) DO NOTHING`,
          [faltanEnInventario.map(x => String(x.sku).trim()), faltanEnInventario.map(x => x.name)]
        );
        insertados = r.rowCount;
      }
      res.json({
        success: true,
        copiados_a_inventario: insertados,
        // Estos existen solo en Inventario: no se pasan al POS porque no tienen precio.
        // Entrarán al POS cuando se reciban por Recepción.
        solo_en_inventario: soloEnInventario.length,
      });
    } catch (err) {
      console.error('[sync-catalogo POST]', err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};

// Existencia oficial = suma de lo capturado en la pestaña Inventario para ese código y almacén,
// en la toma (corrida) más reciente.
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

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
