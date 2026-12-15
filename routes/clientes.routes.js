// routes/clientes.routes.js  (API de inventario)
// Clientes para pos-compras (Electron): datos fiscales y CFDI, teléfonos, direcciones,
// monedero (customer_wallet_movements) e historial de compras.
// Usa las mismas tablas que el punto de venta de escritorio (pos-app / pos-api).
//
// Montaje en server.js:
//   const clientesRoutes = require('./routes/clientes.routes');
//   app.use('/api/clientes', clientesRoutes(poolComercial));
//
// Solo GET y POST (el CORS de esta API solo permite esos métodos).

const express = require('express');

const n = (v) => Number(v) || 0;
// Las fechas se guardan en UTC (timestamp sin zona); se devuelven como texto en hora de México
const LOCAL = (col) => `to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD"T"HH24:MI:SS')`;
const r2 = (v) => Math.round(v * 100) / 100;
const txt = (v, max) => {
  const s = v == null ? '' : String(v).trim();
  return s ? (max ? s.slice(0, max) : s) : null;
};

// Cliente ligado a la venta: sales.customer_id o, en ventas viejas, el movimiento de monedero
const CLIENTE_DE_VENTA = `COALESCE(s.customer_id,
  (SELECT cwm.customer_id FROM customer_wallet_movements cwm WHERE cwm.sale_id = s.id LIMIT 1))`;

// pool → comercialdb
module.exports = function clientesRoutes(pool) {
  const router = express.Router();

  // ============================================================
  // GET /api/clientes/cfdi-usos
  // ============================================================
  router.get('/cfdi-usos', async (_req, res) => {
    try {
      const { rows } = await pool.query(
        'SELECT code, description FROM cfdi_usage_catalog WHERE is_active = TRUE ORDER BY code'
      );
      res.json(rows);
    } catch (err) {
      console.error('[clientes/cfdi]', err);
      res.status(500).json({ error: 'Error al cargar usos de CFDI' });
    }
  });

  // ============================================================
  // GET /api/clientes?org_id=1&q=texto&filtro=activos
  // filtro: activos | con_saldo | con_compras | sin_compras | inactivos | todos
  // Devuelve { items, counts, loyalty_earn_pct }
  // ============================================================
  router.get('/', async (req, res) => {
    const orgId = Number(req.query.org_id) || 1;
    const q = String(req.query.q || '').trim();
    const filtro = String(req.query.filtro || 'activos');
    const limit = Math.min(Number(req.query.limit) || 500, 2000);

    const FILTROS = {
      activos:     'b.is_active',
      con_saldo:   'b.is_active AND b.wallet_balance > 0',
      con_compras: 'b.is_active AND b.purchases_count > 0',
      sin_compras: 'b.is_active AND b.purchases_count = 0',
      inactivos:   'NOT b.is_active',
      todos:       'TRUE',
    };
    if (!FILTROS[filtro]) return res.status(400).json({ error: 'Filtro inválido' });

    const params = [orgId];
    let cond = 'TRUE';
    if (q) {
      params.push(`%${q}%`);
      cond = `(b.name ILIKE $2 OR b.rfc ILIKE $2 OR b.email ILIKE $2 OR b.business_name ILIKE $2
               OR EXISTS (SELECT 1 FROM customer_phones cp WHERE cp.customer_id = b.id AND cp.phone ILIKE $2)
               OR b.phone ILIKE $2)`;
    }

    const base = `
      WITH ventas AS (
        SELECT ${CLIENTE_DE_VENTA} AS customer_id, s.total, s.created_at
          FROM sales s
         WHERE NOT COALESCE(s.is_cancelled, FALSE)
      ),
      b AS (
        SELECT c.id, c.name, c.rfc, c.business_name, c.email, c.phone, c.cfdi_usage, c.tax_regime,
               COALESCE(c.is_active, TRUE) AS is_active, COALESCE(c.wallet_balance, 0) AS wallet_balance, ${LOCAL('c.created_at')} AS created_at,
               (SELECT cp.phone FROM customer_phones cp WHERE cp.customer_id = c.id
                 ORDER BY cp.is_primary DESC, cp.id LIMIT 1) AS primary_phone,
               COALESCE(v.cnt, 0) AS purchases_count, COALESCE(v.total, 0) AS total_spent, ${LOCAL('v.last_at')} AS last_purchase_at
          FROM customers c
          LEFT JOIN (SELECT customer_id, COUNT(*) AS cnt, SUM(total) AS total, MAX(created_at) AS last_at
                       FROM ventas GROUP BY customer_id) v ON v.customer_id = c.id
         WHERE c.org_id = $1
      )`;

    try {
      const [items, counts, org] = await Promise.all([
        pool.query(`${base} SELECT * FROM b WHERE ${FILTROS[filtro]} AND ${cond} ORDER BY b.name LIMIT ${limit}`, params),
        pool.query(`${base} SELECT ${Object.entries(FILTROS).map(([k, c]) => `COUNT(*) FILTER (WHERE ${c})::int AS ${k}`).join(', ')}
                     FROM b WHERE ${cond}`, params),
        pool.query('SELECT COALESCE(loyalty_earn_pct, 0) AS pct FROM organizations WHERE id = $1', [orgId]),
      ]);
      res.json({
        items: items.rows.map(r => ({
          id: r.id, name: r.name, rfc: r.rfc, business_name: r.business_name, email: r.email,
          phone: r.primary_phone || r.phone, cfdi_usage: r.cfdi_usage, tax_regime: r.tax_regime,
          is_active: r.is_active, wallet_balance: n(r.wallet_balance), created_at: r.created_at,
          purchases_count: n(r.purchases_count), total_spent: n(r.total_spent), last_purchase_at: r.last_purchase_at,
        })),
        counts: counts.rows[0],
        loyalty_earn_pct: n(org.rows[0] && org.rows[0].pct),
      });
    } catch (err) {
      console.error('[clientes/list]', err);
      res.status(500).json({ error: 'Error al cargar clientes' });
    }
  });

  // ============================================================
  // GET /api/clientes/:id?org_id=1  → ficha completa
  // ============================================================
  router.get('/:id', async (req, res) => {
    const id = Number(req.params.id);
    const orgId = Number(req.query.org_id) || 1;
    try {
      const c = await pool.query('SELECT * FROM customers WHERE id = $1 AND org_id = $2', [id, orgId]);
      if (!c.rows.length) return res.status(404).json({ error: 'Cliente no encontrado' });

      const [phones, addresses, wallet, ventas, resumen, top, facturas] = await Promise.all([
        pool.query('SELECT id, phone, label, is_primary FROM customer_phones WHERE customer_id = $1 ORDER BY is_primary DESC, id', [id]),
        pool.query('SELECT * FROM customer_addresses WHERE customer_id = $1 ORDER BY is_primary DESC, id', [id]),
        pool.query(
          `SELECT id, sale_id, movement_type, amount, balance_after, notes, ${LOCAL('created_at')} AS created_at
             FROM customer_wallet_movements WHERE customer_id = $1 ORDER BY customer_wallet_movements.created_at DESC, id DESC LIMIT 200`,
          [id]
        ),
        pool.query(
          `SELECT s.id, ${LOCAL('s.created_at')} AS created_at, s.total, COALESCE(s.discount_amount, 0) AS discount_amount, s.is_cancelled,
                  o.name AS org_name, u.name AS cashier_name,
                  (SELECT COALESCE(SUM(sd.quantity), 0) FROM sale_details sd WHERE sd.sale_id = s.id)
                    + (SELECT COALESCE(SUM(cd.quantity), 0) FROM cafe_sale_details cd WHERE cd.sale_id = s.id) AS pieces,
                  (SELECT string_agg(pm.name || ' ' || to_char(sp.amount, 'FM999999990.00'), ', ')
                     FROM sale_payments sp JOIN payment_methods pm ON pm.id = sp.payment_method_id
                    WHERE sp.sale_id = s.id) AS payments,
                  (SELECT COALESCE(SUM(sr.amount), 0) FROM sale_returns sr
                    WHERE sr.original_sale_id = s.id AND sr.return_type = 'partial') AS returned_amount,
                  EXISTS (SELECT 1 FROM billing_data bd WHERE bd.sale_id = s.id) AS invoice_requested
             FROM sales s
             JOIN organizations o ON o.id = s.org_id
             LEFT JOIN users u ON u.id = s.user_id
            WHERE ${CLIENTE_DE_VENTA} = $1
            ORDER BY s.created_at DESC
            LIMIT 200`,
          [id]
        ),
        pool.query(
          `SELECT COUNT(*) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE))::int AS purchases_count,
                  COALESCE(SUM(s.total) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE)), 0) AS total_spent,
                  ${LOCAL('MIN(s.created_at)')} AS first_purchase_at, ${LOCAL('MAX(s.created_at)')} AS last_purchase_at
             FROM sales s WHERE ${CLIENTE_DE_VENTA} = $1`,
          [id]
        ),
        pool.query(
          `SELECT x.name, SUM(x.qty) AS qty, SUM(x.total) AS total FROM (
              SELECT p.name, sd.quantity - COALESCE(sd.returned_quantity, 0) AS qty,
                     (sd.quantity - COALESCE(sd.returned_quantity, 0)) * sd.unit_price AS total
                FROM sales s JOIN sale_details sd ON sd.sale_id = s.id JOIN products p ON p.id = sd.product_id
               WHERE ${CLIENTE_DE_VENTA} = $1 AND NOT COALESCE(s.is_cancelled, FALSE)
              UNION ALL
              SELECT cd.name, cd.quantity - COALESCE(cd.returned_quantity, 0),
                     (cd.quantity - COALESCE(cd.returned_quantity, 0)) * cd.unit_price
                FROM sales s JOIN cafe_sale_details cd ON cd.sale_id = s.id
               WHERE ${CLIENTE_DE_VENTA} = $1 AND NOT COALESCE(s.is_cancelled, FALSE)
           ) x GROUP BY x.name HAVING SUM(x.qty) > 0 ORDER BY SUM(x.qty) DESC LIMIT 10`,
          [id]
        ),
        pool.query(
          `SELECT bd.id, bd.sale_id, bd.status, bd.customer_rfc, bd.customer_name, bd.uso_cfdi, bd.customer_email,
                  ${LOCAL('COALESCE(bd.fecha_venta, s.created_at)')} AS sale_date, s.total
             FROM billing_data bd JOIN sales s ON s.id = bd.sale_id
            WHERE ${CLIENTE_DE_VENTA} = $1
               OR ($2::text IS NOT NULL AND UPPER(bd.customer_rfc) = UPPER($2))
            ORDER BY bd.id DESC LIMIT 100`,
          [id, c.rows[0].rfc || null]
        ),
      ]);

      const cu = c.rows[0];
      const rs = resumen.rows[0];
      res.json({
        customer: {
          id: cu.id, org_id: cu.org_id, name: cu.name, rfc: cu.rfc, business_name: cu.business_name, email: cu.email,
          tax_regime: cu.tax_regime, zip_code: cu.zip_code, cfdi_usage: cu.cfdi_usage,
          is_active: cu.is_active !== false, wallet_balance: n(cu.wallet_balance),
        },
        phones: phones.rows,
        addresses: addresses.rows,
        wallet: wallet.rows.map(w => ({ ...w, amount: n(w.amount), balance_after: n(w.balance_after) })),
        summary: {
          purchases_count: rs.purchases_count, total_spent: n(rs.total_spent),
          avg_ticket: rs.purchases_count ? r2(n(rs.total_spent) / rs.purchases_count) : 0,
          first_purchase_at: rs.first_purchase_at, last_purchase_at: rs.last_purchase_at,
          wallet_earned: r2(wallet.rows.filter(w => n(w.amount) > 0).reduce((a, w) => a + n(w.amount), 0)),
          wallet_used: r2(-wallet.rows.filter(w => n(w.amount) < 0).reduce((a, w) => a + n(w.amount), 0)),
        },
        sales: ventas.rows.map(s => ({
          id: s.id, created_at: s.created_at, total: n(s.total), discount_amount: n(s.discount_amount),
          is_cancelled: !!s.is_cancelled, org_name: s.org_name, cashier_name: s.cashier_name, pieces: n(s.pieces),
          payments: s.payments, returned_amount: n(s.returned_amount), invoice_requested: s.invoice_requested,
        })),
        top_products: top.rows.map(t => ({ name: t.name, qty: n(t.qty), total: n(t.total) })),
        invoices: facturas.rows.map(f => ({ ...f, total: n(f.total) })),
      });
    } catch (err) {
      console.error('[clientes/ficha]', err);
      res.status(500).json({ error: 'Error al consultar el cliente' });
    }
  });

  // ============================================================
  // POST /api/clientes                → alta
  // POST /api/clientes/:id/update     → edición (teléfonos y direcciones se reemplazan completos)
  // { org_id, name, business_name, rfc, email, tax_regime, zip_code, cfdi_usage, is_active,
  //   phones: [{ phone, label, is_primary }], addresses: [{ label, street, ext_number, ... , is_primary }] }
  // ============================================================
  router.post('/', (req, res) => guardar(req, res, null));
  router.post('/:id/update', (req, res) => guardar(req, res, Number(req.params.id)));

  async function guardar(req, res, id) {
    const b = req.body || {};
    const orgId = Number(b.org_id) || 1;
    const d = datosCliente(b);
    if (d.error) return res.status(400).json({ error: d.error });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (d.rfc && !['XAXX010101000', 'XEXX010101000'].includes(d.rfc)) {
        const dup = await client.query(
          'SELECT id, name FROM customers WHERE org_id = $1 AND UPPER(rfc) = $2 AND id <> COALESCE($3, -1) LIMIT 1',
          [orgId, d.rfc, id]
        );
        if (dup.rows.length) throw httpError(409, `El RFC ${d.rfc} ya está registrado con ${dup.rows[0].name}`);
      }
      for (const p of d.phones) {
        const dup = await client.query(
          `SELECT c.name FROM customer_phones cp JOIN customers c ON c.id = cp.customer_id
            WHERE c.org_id = $1 AND regexp_replace(cp.phone, '\\D', '', 'g') = $2 AND c.id <> COALESCE($3, -1) LIMIT 1`,
          [orgId, p.phone.replace(/\D/g, ''), id]
        );
        if (dup.rows.length) throw httpError(409, `El teléfono ${p.phone} ya es de ${dup.rows[0].name}`);
      }

      const principalTel = d.phones.find(p => p.is_primary) || d.phones[0];
      const principalDir = d.addresses.find(a => a.is_primary) || d.addresses[0];
      const dirTexto = principalDir
        ? [principalDir.street, principalDir.ext_number, principalDir.neighborhood, principalDir.city].filter(Boolean).join(', ')
        : null;

      let customerId = id;
      if (id) {
        const upd = await client.query(
          `UPDATE customers SET name = $3, business_name = $4, rfc = $5, email = $6, tax_regime = $7,
                  zip_code = $8, cfdi_usage = $9, is_active = $10, phone = $11, address = $12
            WHERE id = $1 AND org_id = $2 RETURNING id`,
          [id, orgId, d.name, d.business_name, d.rfc, d.email, d.tax_regime, d.zip_code, d.cfdi_usage, d.is_active,
           principalTel ? principalTel.phone : null, dirTexto]
        );
        if (!upd.rows.length) throw httpError(404, 'Cliente no encontrado');
        await client.query('DELETE FROM customer_phones WHERE customer_id = $1', [id]);
        await client.query('DELETE FROM customer_addresses WHERE customer_id = $1', [id]);
      } else {
        const ins = await client.query(
          `INSERT INTO customers (org_id, name, business_name, rfc, email, tax_regime, zip_code, cfdi_usage, is_active,
                                  phone, address, wallet_balance)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0) RETURNING id`,
          [orgId, d.name, d.business_name, d.rfc, d.email, d.tax_regime, d.zip_code, d.cfdi_usage, d.is_active,
           principalTel ? principalTel.phone : null, dirTexto]
        );
        customerId = ins.rows[0].id;
      }

      for (const p of d.phones) {
        await client.query(
          'INSERT INTO customer_phones (customer_id, phone, label, is_primary) VALUES ($1, $2, $3, $4)',
          [customerId, p.phone, p.label, p === principalTel]
        );
      }
      for (const a of d.addresses) {
        await client.query(
          `INSERT INTO customer_addresses
             (customer_id, label, street, ext_number, int_number, neighborhood, city, state, zip_code, references_text, is_primary)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [customerId, a.label, a.street, a.ext_number, a.int_number, a.neighborhood, a.city, a.state, a.zip_code,
           a.references_text, a === principalDir]
        );
      }

      await client.query('COMMIT');
      res.json({ success: true, id: customerId });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (!err.status) console.error('[clientes/guardar]', err);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al guardar el cliente' });
    } finally {
      client.release();
    }
  }

  // ============================================================
  // POST /api/clientes/:id/monedero  { org_id, amount (+ abona / − descuenta), notes, user_name }
  // El saldo nunca queda negativo. La nota es obligatoria.
  // ============================================================
  router.post('/:id/monedero', async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const orgId = Number(b.org_id) || 1;
    const amount = r2(n(b.amount));
    const notes = txt(b.notes, 400);
    if (!amount) return res.status(400).json({ error: 'Indica el monto del ajuste' });
    if (!notes) return res.status(400).json({ error: 'Indica el motivo del ajuste' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const c = await client.query(
        'SELECT wallet_balance FROM customers WHERE id = $1 AND org_id = $2 FOR UPDATE', [id, orgId]
      );
      if (!c.rows.length) throw httpError(404, 'Cliente no encontrado');
      const nuevo = r2(n(c.rows[0].wallet_balance) + amount);
      if (nuevo < 0) throw httpError(400, `El saldo no alcanza: tiene ${n(c.rows[0].wallet_balance).toFixed(2)}`);

      await client.query('UPDATE customers SET wallet_balance = $1 WHERE id = $2', [nuevo, id]);
      await client.query(
        `INSERT INTO customer_wallet_movements (customer_id, movement_type, amount, balance_after, notes)
         VALUES ($1, 'adjustment', $2, $3, $4)`,
        [id, amount, nuevo, b.user_name ? `${notes} (${String(b.user_name).slice(0, 60)})` : notes]
      );
      await client.query('COMMIT');
      res.json({ success: true, wallet_balance: nuevo });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (!err.status) console.error('[clientes/monedero]', err);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al ajustar el monedero' });
    } finally {
      client.release();
    }
  });

  return router;
};

// ================= Helpers =================
function datosCliente(b) {
  const name = txt(b.name, 200);
  if (!name) return { error: 'El nombre es obligatorio' };
  const rfc = txt(b.rfc, 15);
  if (rfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i.test(rfc)) return { error: 'RFC inválido (12 o 13 caracteres)' };
  const email = txt(b.email, 100);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'Email inválido' };
  const zip = txt(b.zip_code, 10);
  if (zip && !/^\d{5}$/.test(zip)) return { error: 'El código postal debe tener 5 dígitos' };

  const phones = [];
  for (const p of Array.isArray(b.phones) ? b.phones : []) {
    const phone = txt(p.phone, 20);
    if (!phone) continue;
    if (phone.replace(/\D/g, '').length < 7) return { error: `Teléfono inválido: ${phone}` };
    if (phones.some(x => x.phone.replace(/\D/g, '') === phone.replace(/\D/g, ''))) return { error: `Teléfono repetido: ${phone}` };
    phones.push({ phone, label: txt(p.label, 50) || 'Principal', is_primary: !!p.is_primary });
  }

  const addresses = [];
  for (const a of Array.isArray(b.addresses) ? b.addresses : []) {
    const street = txt(a.street);
    if (!street) continue;
    const az = txt(a.zip_code, 10);
    if (az && !/^\d{5}$/.test(az)) return { error: `CP inválido en la dirección "${street}"` };
    addresses.push({
      label: txt(a.label, 50) || 'Casa', street, ext_number: txt(a.ext_number, 20), int_number: txt(a.int_number, 20),
      neighborhood: txt(a.neighborhood, 100), city: txt(a.city, 100), state: txt(a.state, 100), zip_code: az,
      references_text: txt(a.references_text), is_primary: !!a.is_primary,
    });
  }

  return {
    name: name.toUpperCase(), business_name: txt(b.business_name, 200), rfc: rfc ? rfc.toUpperCase() : null,
    email, tax_regime: txt(b.tax_regime, 100), zip_code: zip, cfdi_usage: txt(b.cfdi_usage, 10),
    is_active: b.is_active !== false, phones, addresses,
  };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
