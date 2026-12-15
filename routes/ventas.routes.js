// routes/ventas.routes.js  (API de inventario)
// Ventas en vivo del punto de venta de escritorio (pos-app → comercialdb.sales).
// Solo lectura: no modifica nada.
//
// Montaje en server.js:
//   const ventasRoutes = require('./routes/ventas.routes');
//   app.use('/api/ventas', ventasRoutes(poolComercial));
//
// Las fechas en `sales.created_at` están en UTC (NOW() del servidor de Azure);
// aquí se convierten a hora de México, igual que en los reportes de pos-api.

const express = require('express');

const TZ = 'America/Mexico_City';
const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(v * 100) / 100;

const hoyMx = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });

module.exports = function ventasRoutes(pool) {
  const router = express.Router();

  // ============================================================
  // GET /api/ventas/en-vivo?warehouse_id=1&date=2026-12-15&org_id=   (org_id vacío = todas)
  // ============================================================
  router.get('/en-vivo', async (req, res) => {
    const warehouseId = Number(req.query.warehouse_id) || 1;
    const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : hoyMx();
    const orgId = Number(req.query.org_id) || null;

    // Ventana del día en UTC (lo que guarda la columna)
    const VENTANA = `s.created_at >= (($2::date)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'
                 AND s.created_at <  (($2::date + 1)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'`;
    const ORG = '($3::int IS NULL OR s.org_id = $3)';
    const params = [warehouseId, fecha, orgId];

    try {
      const [tickets, devoluciones, quitados, productos, cafe] = await Promise.all([
        // ---- Tickets del día ----
        pool.query(
          `SELECT s.id, s.org_id, o.name AS org_name, s.total, COALESCE(s.discount_amount, 0) AS discount_amount,
                  s.discount_notes, COALESCE(s.is_cancelled, FALSE) AS is_cancelled,
                  to_char((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') AS local_time,
                  u.name AS cashier_name,
                  c.id AS customer_id, c.name AS customer_name,
                  EXISTS (SELECT 1 FROM billing_data bd WHERE bd.sale_id = s.id) AS invoice_requested,
                  (SELECT COALESCE(SUM(sr.amount), 0) FROM sale_returns sr
                    WHERE sr.original_sale_id = s.id AND sr.return_type = 'partial') AS returned_amount,
                  COALESCE((SELECT json_agg(json_build_object('method', pm.name, 'amount', sp.amount) ORDER BY sp.id)
                              FROM sale_payments sp JOIN payment_methods pm ON pm.id = sp.payment_method_id
                             WHERE sp.sale_id = s.id), '[]') AS payments,
                  COALESCE((SELECT json_agg(x ORDER BY x.k) FROM (
                       SELECT sd.id AS k, p.name, p.sku, sd.quantity, COALESCE(sd.returned_quantity, 0) AS returned,
                              sd.unit_price, sd.subtotal, FALSE AS cafe
                         FROM sale_details sd JOIN products p ON p.id = sd.product_id WHERE sd.sale_id = s.id
                       UNION ALL
                       SELECT 1000000000 + cd.id, cd.name, NULL, cd.quantity, COALESCE(cd.returned_quantity, 0),
                              cd.unit_price, cd.subtotal, TRUE
                         FROM cafe_sale_details cd WHERE cd.sale_id = s.id
                     ) x), '[]') AS items
             FROM sales s
             JOIN organizations o ON o.id = s.org_id
             LEFT JOIN users u ON u.id = COALESCE(s.user_id,
                  (SELECT im.user_id FROM inventory_movements im
                    WHERE im.reference_type = 'sale' AND im.reference_id = s.id AND im.user_id IS NOT NULL LIMIT 1))
             LEFT JOIN customers c ON c.id = COALESCE(s.customer_id,
                  (SELECT cwm.customer_id FROM customer_wallet_movements cwm WHERE cwm.sale_id = s.id LIMIT 1))
            WHERE s.warehouse_id = $1 AND ${VENTANA} AND ${ORG}
            ORDER BY s.created_at DESC, s.id DESC
            LIMIT 3000`,
          params
        ),
        // ---- Cancelaciones y devoluciones hechas en el día ----
        pool.query(
          `SELECT sr.id, sr.original_sale_id AS sale_id, sr.return_type, sr.amount, sr.reason,
                  to_char((sr.created_at AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') AS local_time,
                  u.name AS user_name, o.name AS org_name,
                  to_char((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') AS sale_time,
                  COALESCE((SELECT string_agg(ri.quantity::numeric(12,0) || ' × ' || ri.product_name, ', ')
                              FROM sale_return_items ri WHERE ri.return_id = sr.id), '') AS items
             FROM sale_returns sr
             JOIN sales s ON s.id = sr.original_sale_id
             JOIN organizations o ON o.id = s.org_id
             LEFT JOIN users u ON u.id = sr.user_id
            WHERE s.warehouse_id = $1 AND ${ORG}
              AND sr.created_at >= (($2::date)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'
              AND sr.created_at <  (($2::date + 1)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'
            ORDER BY sr.created_at DESC`,
          params
        ),
        // ---- Productos quitados del carrito (antes de cobrar) ----
        pool.query(
          `SELECT cr.id, cr.product_name, cr.quantity_removed, cr.reason, u.name AS user_name,
                  to_char((cr.created_at AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM-DD"T"HH24:MI:SS') AS local_time
             FROM cart_item_removals cr
             LEFT JOIN users u ON u.id = cr.user_id
            WHERE cr.warehouse_id = $1 AND ($3::int IS NULL OR cr.org_id = $3 OR cr.org_id IS NULL)
              AND cr.created_at >= (($2::date)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'
              AND cr.created_at <  (($2::date + 1)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'
            ORDER BY cr.created_at DESC
            LIMIT 300`,
          params
        ),
        // ---- Productos de tienda vendidos, con costo e IVA vigentes al momento de la venta ----
        pool.query(
          `SELECT p.sku, p.name,
                  SUM(sd.quantity - COALESCE(sd.returned_quantity, 0)) AS qty,
                  SUM((sd.quantity - COALESCE(sd.returned_quantity, 0)) * sd.unit_price) AS total,
                  SUM((sd.quantity - COALESCE(sd.returned_quantity, 0)) * sd.unit_price / (1 + COALESCE(pr.tax_rate, 16) / 100)) AS revenue_no_tax,
                  SUM((sd.quantity - COALESCE(sd.returned_quantity, 0)) * pr.cost_no_tax) AS cost,
                  BOOL_OR(pr.cost_no_tax IS NULL OR pr.cost_no_tax <= 0) AS missing_cost
             FROM sales s
             JOIN sale_details sd ON sd.sale_id = s.id
             JOIN products p ON p.id = sd.product_id
             LEFT JOIN LATERAL (
                SELECT pp.cost_no_tax, pp.tax_rate FROM product_prices pp
                 WHERE pp.sku = p.sku AND pp.org_id = s.org_id
                 ORDER BY (pp.created_at <= s.created_at) DESC,
                          CASE WHEN pp.created_at <= s.created_at THEN pp.created_at END DESC,
                          pp.created_at ASC
                 LIMIT 1
             ) pr ON TRUE
            WHERE s.warehouse_id = $1 AND ${VENTANA} AND ${ORG} AND NOT COALESCE(s.is_cancelled, FALSE)
            GROUP BY p.sku, p.name
           HAVING SUM(sd.quantity - COALESCE(sd.returned_quantity, 0)) > 0
            ORDER BY qty DESC`,
          params
        ),
        // ---- Cafetería (sin costo registrado) ----
        pool.query(
          `SELECT cd.name, SUM(cd.quantity - COALESCE(cd.returned_quantity, 0)) AS qty,
                  SUM((cd.quantity - COALESCE(cd.returned_quantity, 0)) * cd.unit_price) AS total
             FROM sales s JOIN cafe_sale_details cd ON cd.sale_id = s.id
            WHERE s.warehouse_id = $1 AND ${VENTANA} AND ${ORG} AND NOT COALESCE(s.is_cancelled, FALSE)
            GROUP BY cd.name
           HAVING SUM(cd.quantity - COALESCE(cd.returned_quantity, 0)) > 0
            ORDER BY qty DESC`,
          params
        ),
      ]);

      // ---------- Tickets ----------
      const lista = tickets.rows.map(t => {
        const items = (t.items || []).map(i => ({
          name: i.name, sku: i.sku, quantity: n(i.quantity), returned: n(i.returned),
          unit_price: n(i.unit_price), subtotal: n(i.subtotal), cafe: !!i.cafe,
        }));
        return {
          id: t.id, org_id: t.org_id, org_name: t.org_name, local_time: t.local_time,
          total: n(t.total), discount_amount: n(t.discount_amount), discount_notes: t.discount_notes,
          is_cancelled: t.is_cancelled, returned_amount: n(t.returned_amount),
          cashier_name: t.cashier_name, customer_id: t.customer_id, customer_name: t.customer_name,
          invoice_requested: t.invoice_requested,
          payments: (t.payments || []).map(p => ({ method: p.method, amount: n(p.amount) })),
          items,
          pieces: items.reduce((a, i) => a + i.quantity - i.returned, 0),
        };
      });

      const validos = lista.filter(t => !t.is_cancelled);
      const cancelados = lista.filter(t => t.is_cancelled);
      const bruto = validos.reduce((a, t) => a + t.total, 0);
      const devParciales = devoluciones.rows
        .filter(d => d.return_type === 'partial').reduce((a, d) => a + n(d.amount), 0);
      const neto = bruto - devParciales;

      // Por forma de pago
      const pagos = new Map();
      for (const t of validos) for (const p of t.payments) {
        const x = pagos.get(p.method) || { method: p.method, amount: 0, count: 0 };
        x.amount += p.amount; x.count += 1;
        pagos.set(p.method, x);
      }

      // Por hora (0-23, hora de México)
      const porHora = Array.from({ length: 24 }, (_, h) => ({ hour: h, total: 0, tickets: 0 }));
      for (const t of validos) {
        const h = Number(t.local_time.slice(11, 13));
        porHora[h].total += t.total; porHora[h].tickets += 1;
      }

      // Por cajero y por empresa
      const agrupar = (key) => {
        const m = new Map();
        for (const t of validos) {
          const k = t[key] || 'Sin registrar';
          const x = m.get(k) || { name: k, total: 0, tickets: 0 };
          x.total += t.total; x.tickets += 1;
          m.set(k, x);
        }
        return [...m.values()].map(x => ({ ...x, total: r2(x.total) })).sort((a, b) => b.total - a.total);
      };

      // Utilidad estimada (solo productos de tienda con costo)
      const prods = productos.rows.map(p => {
        const revenue = n(p.revenue_no_tax);
        const cost = p.missing_cost ? null : n(p.cost);
        return {
          sku: p.sku, name: p.name, qty: n(p.qty), total: r2(n(p.total)),
          revenue_no_tax: r2(revenue), cost: cost == null ? null : r2(cost),
          profit: cost == null ? null : r2(revenue - cost),
          margin_pct: cost ? r2(((revenue - cost) / cost) * 100) : null,
        };
      });
      const conCosto = prods.filter(p => p.cost != null);
      const ingresoSinIva = conCosto.reduce((a, p) => a + p.revenue_no_tax, 0);
      const costo = conCosto.reduce((a, p) => a + p.cost, 0);

      const ultimoId = lista.length ? Math.max(...lista.map(t => t.id)) : null;

      res.json({
        date: fecha,
        is_today: fecha === hoyMx(),
        server_time: new Date().toLocaleString('sv-SE', { timeZone: TZ }).replace(' ', 'T'),
        last_sale_id: ultimoId,
        summary: {
          tickets: validos.length,
          gross_total: r2(bruto),
          returns_total: r2(devParciales),
          net_total: r2(neto),
          avg_ticket: validos.length ? r2(neto / validos.length) : 0,
          pieces: r2(validos.reduce((a, t) => a + t.pieces, 0)),
          discounts_total: r2(validos.reduce((a, t) => a + t.discount_amount, 0)),
          discounted_tickets: validos.filter(t => t.discount_amount > 0).length,
          cancelled_count: cancelados.length,
          cancelled_total: r2(cancelados.reduce((a, t) => a + t.total, 0)),
          returns_count: devoluciones.rows.filter(d => d.return_type === 'partial').length,
          cart_removals_count: quitados.rows.length,
          customers_identified: new Set(validos.filter(t => t.customer_id).map(t => t.customer_id)).size,
          invoices_requested: validos.filter(t => t.invoice_requested).length,
          profit: {
            revenue_no_tax: r2(ingresoSinIva),
            cost: r2(costo),
            profit: r2(ingresoSinIva - costo),
            margin_pct: costo > 0 ? r2(((ingresoSinIva - costo) / costo) * 100) : null,
            products_without_cost: prods.length - conCosto.length,
            cafe_total: r2(cafe.rows.reduce((a, c) => a + n(c.total), 0)),
          },
        },
        by_payment: [...pagos.values()].map(p => ({ ...p, amount: r2(p.amount) })).sort((a, b) => b.amount - a.amount),
        by_hour: porHora.map(h => ({ ...h, total: r2(h.total) })),
        by_cashier: agrupar('cashier_name'),
        by_org: agrupar('org_name'),
        top_products: prods.slice(0, 30),
        top_cafe: cafe.rows.slice(0, 15).map(c => ({ name: c.name, qty: n(c.qty), total: r2(n(c.total)) })),
        tickets: lista.slice(0, 500),
        returns: devoluciones.rows.map(d => ({
          id: d.id, sale_id: d.sale_id, type: d.return_type, amount: n(d.amount), reason: d.reason,
          local_time: d.local_time, sale_time: d.sale_time, user_name: d.user_name, org_name: d.org_name, items: d.items,
        })),
        cart_removals: quitados.rows.map(q => ({
          id: q.id, product_name: q.product_name, quantity: n(q.quantity_removed), reason: q.reason,
          user_name: q.user_name, local_time: q.local_time,
        })),
      });
    } catch (err) {
      console.error('[ventas/en-vivo]', err);
      res.status(500).json({ error: 'Error al cargar las ventas' });
    }
  });

  return router;
};
