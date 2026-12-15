// routes/reportes.routes.js  (API de inventario)
// Reporteador de pos-compras (Electron) y Punto de Reorden. Solo lectura.
//
// Montaje en server.js:
//   const reportesRoutes = require('./routes/reportes.routes');
//   app.use('/api/reportes', reportesRoutes(poolComercial));
//
// Todos los reportes responden con la misma forma, para que la pantalla los pinte igual:
//   { title, columns: [{ key, label, type }], rows: [...], totals: { key: valor }, kpis: [{ label, value, type }], notes }
//   type: text | int | num | money | pct | date | datetime
//
// Las fechas se guardan en UTC; los filtros from/to son días de México (YYYY-MM-DD).

const express = require('express');

const TZ = 'America/Mexico_City';
const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(v * 100) / 100;
const LOCAL = (col) => `to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM-DD"T"HH24:MI:SS')`;
const LOCAL_DAY = (col) => `to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}', 'YYYY-MM-DD')`;
// Rango [from, to] en días de México → condición sobre una columna en UTC ($1 = from, $2 = to)
const RANGO = (col, a = '$1', b = '$2') =>
  `${col} >= ((${a}::date)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'
   AND ${col} < ((${b}::date + 1)::timestamp AT TIME ZONE '${TZ}') AT TIME ZONE 'UTC'`;
// Cajero de la venta (ventas viejas: el usuario del movimiento de inventario)
const CAJERO = `COALESCE(s.user_id, (SELECT im.user_id FROM inventory_movements im
  WHERE im.reference_type = 'sale' AND im.reference_id = s.id AND im.user_id IS NOT NULL LIMIT 1))`;

const hoyMx = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const fechaOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const sumar = (rows, keys) => Object.fromEntries(keys.map(k => [k, r2(rows.reduce((a, r) => a + n(r[k]), 0))]));

module.exports = function reportesRoutes(pool) {
  const router = express.Router();

  // Parámetros comunes
  const params = (req) => {
    const to = fechaOk(req.query.to) ? req.query.to : hoyMx();
    const from = fechaOk(req.query.from) ? req.query.from : to;
    return {
      from: from <= to ? from : to,
      to: from <= to ? to : from,
      orgId: Number(req.query.org_id) || null,
      warehouseId: Number(req.query.warehouse_id) || 1,
    };
  };

  const REPORTES = {
    // ==================== VENTAS ====================
    'ventas-diarias': async (req) => {
      const { from, to, orgId, warehouseId } = params(req);
      const args = [from, to, warehouseId, orgId];
      const BASE = `s.warehouse_id = $3 AND ($4::int IS NULL OR s.org_id = $4) AND ${RANGO('s.created_at')}`;
      const [dias, pagos, devs] = await Promise.all([
        pool.query(
          `SELECT ${LOCAL_DAY('s.created_at')} AS dia,
                  COUNT(*) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE))::int AS tickets,
                  COALESCE(SUM(s.total) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE)), 0) AS bruta,
                  COALESCE(SUM(s.discount_amount) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE)), 0) AS descuentos,
                  COUNT(*) FILTER (WHERE s.is_cancelled)::int AS canceladas,
                  COALESCE(SUM(s.total) FILTER (WHERE s.is_cancelled), 0) AS canceladas_monto
             FROM sales s WHERE ${BASE} GROUP BY dia`, args),
        pool.query(
          `SELECT ${LOCAL_DAY('s.created_at')} AS dia, pm.name AS metodo, SUM(sp.amount) AS monto
             FROM sales s JOIN sale_payments sp ON sp.sale_id = s.id JOIN payment_methods pm ON pm.id = sp.payment_method_id
            WHERE ${BASE} AND NOT COALESCE(s.is_cancelled, FALSE) GROUP BY dia, pm.name`, args),
        pool.query(
          `SELECT ${LOCAL_DAY('sr.created_at')} AS dia, SUM(sr.amount) AS monto
             FROM sale_returns sr JOIN sales s ON s.id = sr.original_sale_id
            WHERE sr.return_type = 'partial' AND s.warehouse_id = $3 AND ($4::int IS NULL OR s.org_id = $4)
              AND ${RANGO('sr.created_at')} GROUP BY dia`, args),
      ]);
      const metodos = [...new Set(pagos.rows.map(p => p.metodo))].sort();
      const keyMetodo = (m) => `pago_${m.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
      const porDia = new Map();
      const fila = (dia) => {
        if (!porDia.has(dia)) porDia.set(dia, { dia, tickets: 0, bruta: 0, descuentos: 0, devoluciones: 0, canceladas: 0, canceladas_monto: 0 });
        return porDia.get(dia);
      };
      for (const d of dias.rows) Object.assign(fila(d.dia), { tickets: d.tickets, bruta: n(d.bruta), descuentos: n(d.descuentos), canceladas: d.canceladas, canceladas_monto: n(d.canceladas_monto) });
      for (const d of devs.rows) fila(d.dia).devoluciones = n(d.monto);
      for (const p of pagos.rows) fila(p.dia)[keyMetodo(p.metodo)] = n(p.monto);
      const rows = [...porDia.values()].sort((a, b) => b.dia.localeCompare(a.dia)).map(r => ({
        ...r, neta: r2(r.bruta - r.devoluciones), promedio: r.tickets ? r2((r.bruta - r.devoluciones) / r.tickets) : 0,
      }));
      const columns = [
        { key: 'dia', label: 'Día', type: 'date' },
        { key: 'tickets', label: 'Tickets', type: 'int' },
        { key: 'bruta', label: 'Venta bruta', type: 'money' },
        { key: 'devoluciones', label: 'Devoluciones', type: 'money' },
        { key: 'neta', label: 'Venta neta', type: 'money' },
        { key: 'promedio', label: 'Ticket promedio', type: 'money' },
        { key: 'descuentos', label: 'Descuentos', type: 'money' },
        { key: 'canceladas', label: 'Canceladas', type: 'int' },
        { key: 'canceladas_monto', label: '$ cancelado', type: 'money' },
        ...metodos.map(m => ({ key: keyMetodo(m), label: m, type: 'money' })),
      ];
      const totals = sumar(rows, columns.filter(c => c.type !== 'date').map(c => c.key));
      totals.promedio = totals.tickets ? r2(totals.neta / totals.tickets) : 0;
      return {
        title: 'Ventas por día', columns, rows, totals,
        kpis: [
          { label: 'Venta neta', value: totals.neta, type: 'money' },
          { label: 'Tickets', value: totals.tickets, type: 'int' },
          { label: 'Ticket promedio', value: totals.promedio, type: 'money' },
          { label: 'Descuentos', value: totals.descuentos, type: 'money' },
          { label: 'Cancelado', value: totals.canceladas_monto, type: 'money' },
        ],
        notes: 'Venta neta = suma de tickets no cancelados − devoluciones parciales del día. Las formas de pago suman lo cobrado en los tickets no cancelados.',
      };
    },

    'ventas-producto': async (req) => {
      const { from, to, orgId, warehouseId } = params(req);
      const args = [from, to, warehouseId, orgId];
      const BASE = `s.warehouse_id = $3 AND ($4::int IS NULL OR s.org_id = $4) AND ${RANGO('s.created_at')} AND NOT COALESCE(s.is_cancelled, FALSE)`;
      const [tienda, cafe] = await Promise.all([
        pool.query(
          `SELECT p.sku, p.name, COALESCE(NULLIF(TRIM(p.category), ''), 'SIN CATEGORÍA') AS categoria,
                  SUM(sd.quantity - COALESCE(sd.returned_quantity, 0)) AS cantidad,
                  SUM((sd.quantity - COALESCE(sd.returned_quantity, 0)) * sd.unit_price) AS venta,
                  SUM((sd.quantity - COALESCE(sd.returned_quantity, 0)) * sd.unit_price / (1 + COALESCE(pr.tax_rate, 16) / 100)) AS venta_sin_iva,
                  SUM((sd.quantity - COALESCE(sd.returned_quantity, 0)) * pr.cost_no_tax) AS costo,
                  BOOL_OR(pr.cost_no_tax IS NULL OR pr.cost_no_tax <= 0) AS sin_costo,
                  COUNT(DISTINCT s.id)::int AS tickets
             FROM sales s JOIN sale_details sd ON sd.sale_id = s.id JOIN products p ON p.id = sd.product_id
             LEFT JOIN LATERAL (
               SELECT pp.cost_no_tax, pp.tax_rate FROM product_prices pp
                WHERE pp.sku = p.sku AND pp.org_id = s.org_id
                ORDER BY (pp.created_at <= s.created_at) DESC,
                         CASE WHEN pp.created_at <= s.created_at THEN pp.created_at END DESC, pp.created_at ASC
                LIMIT 1) pr ON TRUE
            WHERE ${BASE}
            GROUP BY p.sku, p.name, categoria
           HAVING SUM(sd.quantity - COALESCE(sd.returned_quantity, 0)) <> 0`, args),
        pool.query(
          `SELECT cd.name, SUM(cd.quantity - COALESCE(cd.returned_quantity, 0)) AS cantidad,
                  SUM((cd.quantity - COALESCE(cd.returned_quantity, 0)) * cd.unit_price) AS venta,
                  COUNT(DISTINCT s.id)::int AS tickets
             FROM sales s JOIN cafe_sale_details cd ON cd.sale_id = s.id
            WHERE ${BASE} GROUP BY cd.name
           HAVING SUM(cd.quantity - COALESCE(cd.returned_quantity, 0)) <> 0`, args),
      ]);
      const rows = [
        ...tienda.rows.map(p => {
          const costo = p.sin_costo ? null : r2(n(p.costo));
          const sinIva = r2(n(p.venta_sin_iva));
          return {
            sku: p.sku, producto: p.name, categoria: p.categoria, tickets: p.tickets, cantidad: n(p.cantidad),
            venta: r2(n(p.venta)), venta_sin_iva: sinIva, costo, utilidad: costo == null ? null : r2(sinIva - costo),
            margen: costo ? r2(((sinIva - costo) / costo) * 100) : null,
          };
        }),
        ...cafe.rows.map(c => ({
          sku: '', producto: c.name, categoria: 'CAFETERÍA', tickets: c.tickets, cantidad: n(c.cantidad),
          venta: r2(n(c.venta)), venta_sin_iva: null, costo: null, utilidad: null, margen: null,
        })),
      ].sort((a, b) => b.venta - a.venta);
      const totalVenta = rows.reduce((a, r) => a + r.venta, 0) || 1;
      rows.forEach(r => { r.participacion = r2((r.venta / totalVenta) * 100); });
      const totals = sumar(rows, ['cantidad', 'venta', 'venta_sin_iva', 'costo', 'utilidad']);
      const conCosto = rows.filter(r => r.costo != null);
      const cSum = conCosto.reduce((a, r) => a + r.costo, 0);
      totals.margen = cSum ? r2((conCosto.reduce((a, r) => a + r.utilidad, 0) / cSum) * 100) : null;
      totals.participacion = 100;
      return {
        title: 'Ventas por producto',
        columns: [
          { key: 'sku', label: 'Código', type: 'text' },
          { key: 'producto', label: 'Producto', type: 'text' },
          { key: 'categoria', label: 'Categoría', type: 'text' },
          { key: 'cantidad', label: 'Cantidad', type: 'num' },
          { key: 'tickets', label: 'Tickets', type: 'int' },
          { key: 'venta', label: 'Venta', type: 'money' },
          { key: 'participacion', label: '% de la venta', type: 'pct' },
          { key: 'venta_sin_iva', label: 'Venta sin IVA', type: 'money' },
          { key: 'costo', label: 'Costo', type: 'money' },
          { key: 'utilidad', label: 'Utilidad', type: 'money' },
          { key: 'margen', label: 'Margen s/costo', type: 'pct' },
        ],
        rows, totals,
        kpis: [
          { label: 'Venta', value: totals.venta, type: 'money' },
          { label: 'Utilidad estimada', value: totals.utilidad, type: 'money' },
          { label: 'Margen sobre costo', value: totals.margen, type: 'pct' },
          { label: 'Productos distintos', value: rows.length, type: 'int' },
          { label: 'Sin costo registrado', value: rows.filter(r => r.costo == null).length, type: 'int' },
        ],
        notes: 'Utilidad = venta sin IVA − costo vigente al momento de cada venta (historial de precios). Descuentos del ticket no incluidos. Cafetería no tiene costo registrado.',
      };
    },

    'ventas-categoria': async (req) => {
      const base = await REPORTES['ventas-producto'](req);
      const m = new Map();
      for (const r of base.rows) {
        const x = m.get(r.categoria) || { categoria: r.categoria, productos: 0, cantidad: 0, venta: 0, venta_sin_iva: 0, costo: 0, utilidad: 0, _cc: 0 };
        x.productos += 1; x.cantidad += r.cantidad; x.venta += r.venta;
        if (r.costo != null) { x.venta_sin_iva += r.venta_sin_iva; x.costo += r.costo; x.utilidad += r.utilidad; x._cc += 1; }
        m.set(r.categoria, x);
      }
      const total = base.totals.venta || 1;
      const rows = [...m.values()].map(x => ({
        categoria: x.categoria, productos: x.productos, cantidad: r2(x.cantidad), venta: r2(x.venta),
        participacion: r2((x.venta / total) * 100), costo: x._cc ? r2(x.costo) : null,
        utilidad: x._cc ? r2(x.utilidad) : null, margen: x.costo ? r2((x.utilidad / x.costo) * 100) : null,
      })).sort((a, b) => b.venta - a.venta);
      const totals = sumar(rows, ['productos', 'cantidad', 'venta', 'costo', 'utilidad']);
      totals.participacion = 100;
      totals.margen = totals.costo ? r2((totals.utilidad / totals.costo) * 100) : null;
      return {
        title: 'Ventas por categoría',
        columns: [
          { key: 'categoria', label: 'Categoría', type: 'text' },
          { key: 'productos', label: 'Productos', type: 'int' },
          { key: 'cantidad', label: 'Cantidad', type: 'num' },
          { key: 'venta', label: 'Venta', type: 'money' },
          { key: 'participacion', label: '% de la venta', type: 'pct' },
          { key: 'costo', label: 'Costo', type: 'money' },
          { key: 'utilidad', label: 'Utilidad', type: 'money' },
          { key: 'margen', label: 'Margen s/costo', type: 'pct' },
        ],
        rows, totals,
        kpis: [
          { label: 'Venta', value: totals.venta, type: 'money' },
          { label: 'Utilidad estimada', value: totals.utilidad, type: 'money' },
          { label: 'Categorías', value: rows.length, type: 'int' },
        ],
        notes: base.notes,
      };
    },

    'ventas-cajero': async (req) => {
      const { from, to, orgId, warehouseId } = params(req);
      const args = [from, to, warehouseId, orgId];
      const [ventas, devs, quitados] = await Promise.all([
        pool.query(
          `SELECT COALESCE(u.name, 'Sin registrar') AS cajero,
                  COUNT(*) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE))::int AS tickets,
                  COALESCE(SUM(s.total) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE)), 0) AS venta,
                  COALESCE(SUM(s.discount_amount) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE)), 0) AS descuentos,
                  COUNT(*) FILTER (WHERE NOT COALESCE(s.is_cancelled, FALSE) AND s.discount_amount > 0)::int AS tickets_descuento,
                  COUNT(*) FILTER (WHERE s.is_cancelled)::int AS canceladas,
                  COALESCE(SUM(s.total) FILTER (WHERE s.is_cancelled), 0) AS canceladas_monto
             FROM sales s LEFT JOIN users u ON u.id = ${CAJERO}
            WHERE s.warehouse_id = $3 AND ($4::int IS NULL OR s.org_id = $4) AND ${RANGO('s.created_at')}
            GROUP BY cajero`, args),
        pool.query(
          `SELECT COALESCE(u.name, 'Sin registrar') AS cajero, COUNT(*)::int AS devoluciones, SUM(sr.amount) AS devoluciones_monto
             FROM sale_returns sr JOIN sales s ON s.id = sr.original_sale_id LEFT JOIN users u ON u.id = sr.user_id
            WHERE sr.return_type = 'partial' AND s.warehouse_id = $3 AND ($4::int IS NULL OR s.org_id = $4)
              AND ${RANGO('sr.created_at')} GROUP BY cajero`, args),
        pool.query(
          `SELECT COALESCE(u.name, 'Sin registrar') AS cajero, COUNT(*)::int AS quitados, SUM(cr.quantity_removed) AS piezas_quitadas
             FROM cart_item_removals cr LEFT JOIN users u ON u.id = cr.user_id
            WHERE cr.warehouse_id = $3 AND ($4::int IS NULL OR cr.org_id = $4 OR cr.org_id IS NULL)
              AND ${RANGO('cr.created_at')} GROUP BY cajero`, args),
      ]);
      const m = new Map();
      const get = (k) => {
        if (!m.has(k)) m.set(k, { cajero: k, tickets: 0, venta: 0, descuentos: 0, tickets_descuento: 0, canceladas: 0, canceladas_monto: 0, devoluciones: 0, devoluciones_monto: 0, quitados: 0, piezas_quitadas: 0 });
        return m.get(k);
      };
      for (const v of ventas.rows) Object.assign(get(v.cajero), { tickets: v.tickets, venta: n(v.venta), descuentos: n(v.descuentos), tickets_descuento: v.tickets_descuento, canceladas: v.canceladas, canceladas_monto: n(v.canceladas_monto) });
      for (const d of devs.rows) Object.assign(get(d.cajero), { devoluciones: d.devoluciones, devoluciones_monto: n(d.devoluciones_monto) });
      for (const q of quitados.rows) Object.assign(get(q.cajero), { quitados: q.quitados, piezas_quitadas: n(q.piezas_quitadas) });
      const rows = [...m.values()].map(r => ({ ...r, promedio: r.tickets ? r2(r.venta / r.tickets) : 0 })).sort((a, b) => b.venta - a.venta);
      const keys = ['tickets', 'venta', 'descuentos', 'tickets_descuento', 'canceladas', 'canceladas_monto', 'devoluciones', 'devoluciones_monto', 'quitados', 'piezas_quitadas'];
      const totals = sumar(rows, keys);
      totals.promedio = totals.tickets ? r2(totals.venta / totals.tickets) : 0;
      return {
        title: 'Ventas por cajero',
        columns: [
          { key: 'cajero', label: 'Cajero', type: 'text' },
          { key: 'tickets', label: 'Tickets', type: 'int' },
          { key: 'venta', label: 'Venta', type: 'money' },
          { key: 'promedio', label: 'Ticket promedio', type: 'money' },
          { key: 'tickets_descuento', label: 'Tickets con desc.', type: 'int' },
          { key: 'descuentos', label: 'Descuentos', type: 'money' },
          { key: 'canceladas', label: 'Canceladas', type: 'int' },
          { key: 'canceladas_monto', label: '$ cancelado', type: 'money' },
          { key: 'devoluciones', label: 'Devoluciones', type: 'int' },
          { key: 'devoluciones_monto', label: '$ devuelto', type: 'money' },
          { key: 'quitados', label: 'Quitados del carrito', type: 'int' },
          { key: 'piezas_quitadas', label: 'Piezas quitadas', type: 'num' },
        ],
        rows, totals,
        kpis: [
          { label: 'Venta', value: totals.venta, type: 'money' },
          { label: 'Cancelado', value: totals.canceladas_monto, type: 'money' },
          { label: 'Devuelto', value: totals.devoluciones_monto, type: 'money' },
          { label: 'Quitados del carrito', value: totals.quitados, type: 'int' },
        ],
        notes: 'Canceladas se cuentan al cajero que hizo la venta; devoluciones y productos quitados, al usuario que los registró.',
      };
    },

    'cancelaciones': async (req) => {
      const { from, to, orgId, warehouseId } = params(req);
      const { rows } = await pool.query(
        `SELECT ${LOCAL('sr.created_at')} AS fecha, sr.original_sale_id AS ticket,
                CASE WHEN sr.return_type = 'full' THEN 'CANCELACIÓN' ELSE 'DEVOLUCIÓN' END AS tipo,
                ${LOCAL('s.created_at')} AS fecha_venta, o.name AS empresa,
                cu.name AS cajero_venta, u.name AS usuario, sr.reason AS motivo, sr.amount AS monto,
                COALESCE((SELECT string_agg(ri.quantity::numeric(12,0) || ' × ' || ri.product_name, ', ')
                            FROM sale_return_items ri WHERE ri.return_id = sr.id), '') AS productos
           FROM sale_returns sr
           JOIN sales s ON s.id = sr.original_sale_id
           JOIN organizations o ON o.id = s.org_id
           LEFT JOIN users u ON u.id = sr.user_id
           LEFT JOIN users cu ON cu.id = ${CAJERO}
          WHERE s.warehouse_id = $3 AND ($4::int IS NULL OR s.org_id = $4) AND ${RANGO('sr.created_at')}
          ORDER BY sr.created_at DESC`,
        [from, to, warehouseId, orgId]
      );
      const data = rows.map(r => ({ ...r, monto: n(r.monto) }));
      const canc = data.filter(r => r.tipo === 'CANCELACIÓN');
      const dev = data.filter(r => r.tipo === 'DEVOLUCIÓN');
      return {
        title: 'Cancelaciones y devoluciones',
        columns: [
          { key: 'fecha', label: 'Fecha', type: 'datetime' },
          { key: 'tipo', label: 'Tipo', type: 'text' },
          { key: 'ticket', label: 'Ticket', type: 'int' },
          { key: 'fecha_venta', label: 'Fecha de venta', type: 'datetime' },
          { key: 'empresa', label: 'Empresa', type: 'text' },
          { key: 'cajero_venta', label: 'Cajero de la venta', type: 'text' },
          { key: 'usuario', label: 'Registró', type: 'text' },
          { key: 'motivo', label: 'Motivo', type: 'text' },
          { key: 'productos', label: 'Productos', type: 'text' },
          { key: 'monto', label: 'Monto', type: 'money' },
        ],
        rows: data, totals: sumar(data, ['monto']),
        kpis: [
          { label: 'Cancelaciones', value: canc.length, type: 'int' },
          { label: '$ cancelado', value: r2(canc.reduce((a, r) => a + r.monto, 0)), type: 'money' },
          { label: 'Devoluciones', value: dev.length, type: 'int' },
          { label: '$ devuelto', value: r2(dev.reduce((a, r) => a + r.monto, 0)), type: 'money' },
        ],
      };
    },

    // ==================== CAJA ====================
    'cortes': async (req) => {
      const { from, to, warehouseId } = params(req);
      const { rows } = await pool.query(
        `SELECT cc.id, ${LOCAL('cc.period_start')} AS inicio, ${LOCAL('cc.period_end')} AS fin, u.name AS cajero,
                COALESCE(cs.opening_fund, 0) AS fondo, cc.sales_total AS venta, cc.expected_cash AS esperado,
                cc.counted_cash AS contado, cc.difference AS diferencia, cc.payments_breakdown, cc.manual_adjustments,
                (SELECT COALESCE(SUM(r.amount), 0) FROM sale_returns r JOIN sales s2 ON s2.id = r.original_sale_id
                  WHERE r.warehouse_id = cc.warehouse_id AND r.created_at > cc.period_start AND r.created_at <= cc.period_end
                    AND (s2.created_at <= cc.period_start OR (r.return_type = 'partial' AND NOT s2.is_cancelled))) AS devoluciones
           FROM cash_cuts cc
           LEFT JOIN users u ON u.id = cc.user_id
           LEFT JOIN cash_shifts cs ON cs.id = cc.shift_id
          WHERE cc.warehouse_id = $3 AND ${RANGO('cc.period_end')}
          ORDER BY cc.period_end DESC`,
        [from, to, warehouseId]
      );
      const data = rows.map(r => {
        const pagos = Array.isArray(r.payments_breakdown) ? r.payments_breakdown : [];
        const ajustes = Array.isArray(r.manual_adjustments) ? r.manual_adjustments : [];
        return {
          corte: r.id, inicio: r.inicio, fin: r.fin, cajero: r.cajero, fondo: n(r.fondo), venta: n(r.venta),
          devoluciones: n(r.devoluciones), esperado: n(r.esperado), contado: n(r.contado), diferencia: n(r.diferencia),
          formas_pago: pagos.map(p => `${p.method_name} $${n(p.total).toFixed(2)}` +
            (p.counted != null && n(p.counted) !== n(p.total) ? ` (confirmado $${n(p.counted).toFixed(2)})` : '')).join(' · '),
          ajustes: ajustes.map(a => `${a.method || ''} $${n(a.amount).toFixed(2)}${a.reason ? ` ${a.reason}` : ''}`).join(' · '),
        };
      });
      const totals = sumar(data, ['fondo', 'venta', 'devoluciones', 'esperado', 'contado', 'diferencia']);
      return {
        title: 'Cortes de caja',
        columns: [
          { key: 'corte', label: 'Corte', type: 'int' },
          { key: 'inicio', label: 'Desde', type: 'datetime' },
          { key: 'fin', label: 'Hasta', type: 'datetime' },
          { key: 'cajero', label: 'Cajero', type: 'text' },
          { key: 'fondo', label: 'Fondo', type: 'money' },
          { key: 'venta', label: 'Venta', type: 'money' },
          { key: 'devoluciones', label: 'Devoluciones', type: 'money' },
          { key: 'esperado', label: 'Efectivo esperado', type: 'money' },
          { key: 'contado', label: 'Efectivo contado', type: 'money' },
          { key: 'diferencia', label: 'Diferencia', type: 'money' },
          { key: 'formas_pago', label: 'Formas de pago', type: 'text' },
          { key: 'ajustes', label: 'Ajustes manuales', type: 'text' },
        ],
        rows: data, totals,
        kpis: [
          { label: 'Cortes', value: data.length, type: 'int' },
          { label: 'Venta', value: totals.venta, type: 'money' },
          { label: 'Faltantes de caja', value: r2(data.filter(r => r.diferencia < 0).reduce((a, r) => a + r.diferencia, 0)), type: 'money' },
          { label: 'Sobrantes de caja', value: r2(data.filter(r => r.diferencia > 0).reduce((a, r) => a + r.diferencia, 0)), type: 'money' },
        ],
        notes: 'Diferencia = efectivo contado − efectivo esperado (fondo + ventas en efectivo − devoluciones − egresos ± reasignaciones), tal como lo calcula el corte del punto de venta.',
      };
    },

    'gastos': async (req) => {
      const { from, to, warehouseId } = params(req);
      const { rows } = await pool.query(
        `SELECT e.id, ${LOCAL('e.created_at')} AS fecha, e.concept AS concepto, e.amount AS monto,
                CASE e.status WHEN 'applied' THEN 'Aplicado' WHEN 'pending' THEN 'Pendiente' WHEN 'cancelled' THEN 'Cancelado' ELSE e.status END AS estatus, ${LOCAL('e.applied_at')} AS aplicado, e.remaining_amount AS pendiente, u.name AS usuario
           FROM expenses e LEFT JOIN users u ON u.id = e.user_id
          WHERE e.warehouse_id = $3 AND ${RANGO('e.created_at')}
          ORDER BY e.created_at DESC`,
        [from, to, warehouseId]
      );
      const data = rows.map(r => ({ ...r, monto: n(r.monto), pendiente: n(r.pendiente) }));
      const totals = sumar(data, ['monto', 'pendiente']);
      const porConcepto = new Map();
      for (const r of data) porConcepto.set(r.concepto, (porConcepto.get(r.concepto) || 0) + r.monto);
      const top = [...porConcepto.entries()].sort((a, b) => b[1] - a[1])[0];
      return {
        title: 'Gastos y egresos de caja',
        columns: [
          { key: 'id', label: '#', type: 'int' },
          { key: 'fecha', label: 'Fecha', type: 'datetime' },
          { key: 'concepto', label: 'Concepto', type: 'text' },
          { key: 'usuario', label: 'Usuario', type: 'text' },
          { key: 'estatus', label: 'Estatus', type: 'text' },
          { key: 'aplicado', label: 'Aplicado', type: 'datetime' },
          { key: 'monto', label: 'Monto', type: 'money' },
          { key: 'pendiente', label: 'Por descontar en corte', type: 'money' },
        ],
        rows: data, totals,
        kpis: [
          { label: 'Gastos', value: totals.monto, type: 'money' },
          { label: 'Registros', value: data.length, type: 'int' },
          ...(top ? [{ label: `Mayor concepto: ${top[0]}`, value: r2(top[1]), type: 'money' }] : []),
        ],
      };
    },

    // ==================== COMPRAS ====================
    'compras-proveedor': async (req) => {
      const { from, to, warehouseId } = params(req);
      const orgId = Number(req.query.org_id) || 1;
      const { rows } = await pool.query(
        `SELECT COALESCE(pr.name, 'Sin proveedor') AS proveedor, pr.rfc,
                COUNT(*)::int AS compras,
                COUNT(*) FILTER (WHERE pu.purchase_type = 'factura')::int AS facturas,
                COUNT(*) FILTER (WHERE pu.purchase_type = 'remision')::int AS remisiones,
                COALESCE(SUM(pu.subtotal), 0) AS subtotal, COALESCE(SUM(pu.tax_total), 0) AS iva,
                COALESCE(SUM(COALESCE(pu.total_before_discount, pu.total)), 0) AS total_bruto,
                COALESCE(SUM(pu.discount_amount), 0) AS descuentos, COALESCE(SUM(pu.total), 0) AS pagado,
                COALESCE(SUM((SELECT SUM(pd.total_pieces) FROM purchase_details pd WHERE pd.purchase_id = pu.id)), 0) AS piezas,
                ${LOCAL('MAX(pu.purchase_date)')} AS ultima
           FROM purchases pu LEFT JOIN providers pr ON pr.id = pu.provider_id
          WHERE pu.org_id = $4 AND (pu.warehouse_id = $3 OR pu.warehouse_id IS NULL) AND ${RANGO('pu.purchase_date')}
          GROUP BY pr.name, pr.rfc ORDER BY pagado DESC`,
        [from, to, warehouseId, orgId]
      );
      const data = rows.map(r => ({
        ...r, subtotal: n(r.subtotal), iva: n(r.iva), total_bruto: n(r.total_bruto), descuentos: n(r.descuentos),
        pagado: n(r.pagado), piezas: n(r.piezas),
      }));
      const tot = data.reduce((a, r) => a + r.pagado, 0) || 1;
      data.forEach(r => { r.participacion = r2((r.pagado / tot) * 100); });
      const totals = sumar(data, ['compras', 'facturas', 'remisiones', 'subtotal', 'iva', 'total_bruto', 'descuentos', 'pagado', 'piezas']);
      totals.participacion = 100;
      return {
        title: 'Compras por proveedor',
        columns: [
          { key: 'proveedor', label: 'Proveedor', type: 'text' },
          { key: 'rfc', label: 'RFC', type: 'text' },
          { key: 'compras', label: 'Compras', type: 'int' },
          { key: 'facturas', label: 'Facturas', type: 'int' },
          { key: 'remisiones', label: 'Remisiones', type: 'int' },
          { key: 'piezas', label: 'Piezas', type: 'num' },
          { key: 'subtotal', label: 'Subtotal', type: 'money' },
          { key: 'iva', label: 'IVA', type: 'money' },
          { key: 'total_bruto', label: 'Total', type: 'money' },
          { key: 'descuentos', label: 'Descuentos', type: 'money' },
          { key: 'pagado', label: 'Pagado', type: 'money' },
          { key: 'participacion', label: '% del total', type: 'pct' },
          { key: 'ultima', label: 'Última compra', type: 'datetime' },
        ],
        rows: data, totals,
        kpis: [
          { label: 'Total pagado', value: totals.pagado, type: 'money' },
          { label: 'Compras', value: totals.compras, type: 'int' },
          { label: 'IVA acreditable', value: totals.iva, type: 'money' },
          { label: 'Descuentos obtenidos', value: totals.descuentos, type: 'money' },
        ],
      };
    },

    // ==================== INVENTARIO ====================
    'valor-inventario': async (req) => {
      const { warehouseId } = params(req);
      const orgId = Number(req.query.org_id) || 1;
      const { rows } = await pool.query(
        `SELECT p.sku, p.name, COALESCE(NULLIF(TRIM(p.category), ''), 'SIN CATEGORÍA') AS categoria,
                (SELECT pr.name FROM provider_products pp JOIN providers pr ON pr.id = pp.provider_id
                  WHERE pp.product_id = p.id AND pp.org_id = op.org_id ORDER BY pp.is_primary DESC LIMIT 1) AS proveedor,
                i.quantity AS existencia, cp.cost_no_tax AS costo, cp.price_with_tax AS precio, cp.tax_rate
           FROM inventory i
           JOIN products p ON p.id = i.product_id
           JOIN organization_products op ON op.product_id = p.id AND op.org_id = i.org_id
           LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = i.org_id
          WHERE i.org_id = $1 AND i.warehouse_id = $2 AND i.quantity <> 0 AND COALESCE(op.is_active, TRUE)
          ORDER BY p.name`,
        [orgId, warehouseId]
      );
      const data = rows.map(r => {
        const ex = n(r.existencia);
        const costo = r.costo == null ? null : n(r.costo);
        const precio = r.precio == null ? null : n(r.precio);
        const valorCosto = costo == null ? null : r2(ex * costo);
        const valorVenta = precio == null ? null : r2(ex * precio);
        const ventaSinIva = precio == null ? null : r2((ex * precio) / (1 + n(r.tax_rate ?? 16) / 100));
        return {
          sku: r.sku, producto: r.name, categoria: r.categoria, proveedor: r.proveedor, existencia: ex,
          costo, valor_costo: valorCosto, precio, valor_venta: valorVenta,
          utilidad_potencial: valorCosto == null || ventaSinIva == null ? null : r2(ventaSinIva - valorCosto),
        };
      }).sort((a, b) => (b.valor_costo || 0) - (a.valor_costo || 0));
      const totals = sumar(data, ['existencia', 'valor_costo', 'valor_venta', 'utilidad_potencial']);
      return {
        title: 'Valor del inventario',
        columns: [
          { key: 'sku', label: 'Código', type: 'text' },
          { key: 'producto', label: 'Producto', type: 'text' },
          { key: 'categoria', label: 'Categoría', type: 'text' },
          { key: 'proveedor', label: 'Proveedor', type: 'text' },
          { key: 'existencia', label: 'Existencia', type: 'num' },
          { key: 'costo', label: 'Costo s/IVA', type: 'money' },
          { key: 'valor_costo', label: 'Valor al costo', type: 'money' },
          { key: 'precio', label: 'Precio venta', type: 'money' },
          { key: 'valor_venta', label: 'Valor a precio de venta', type: 'money' },
          { key: 'utilidad_potencial', label: 'Utilidad potencial', type: 'money' },
        ],
        rows: data, totals,
        kpis: [
          { label: 'Valor al costo', value: totals.valor_costo, type: 'money' },
          { label: 'Valor a precio de venta', value: totals.valor_venta, type: 'money' },
          { label: 'Utilidad potencial', value: totals.utilidad_potencial, type: 'money' },
          { label: 'Productos con existencia', value: data.filter(r => r.existencia > 0).length, type: 'int' },
          { label: 'Existencia negativa', value: data.filter(r => r.existencia < 0).length, type: 'int' },
        ],
        notes: 'Existencia del punto de venta hoy (no usa el rango de fechas). Costo y precio vigentes. Utilidad potencial = valor a precio de venta sin IVA − valor al costo.',
        sin_fechas: true,
      };
    },

    'diferencias-tomas': async (req) => {
      const { from, to } = params(req);
      const orgId = Number(req.query.org_id) || 1;
      const { rows } = await pool.query(
        `SELECT p.sku, p.name, COALESCE(NULLIF(TRIM(p.category), ''), 'SIN CATEGORÍA') AS categoria,
                COUNT(DISTINCT im.reference_id)::int AS tomas,
                COALESCE(SUM(im.quantity_after - im.quantity_before) FILTER (WHERE im.quantity_after < im.quantity_before), 0) AS faltante,
                COALESCE(SUM(im.quantity_after - im.quantity_before) FILTER (WHERE im.quantity_after > im.quantity_before), 0) AS sobrante,
                SUM(im.quantity_after - im.quantity_before) AS neto,
                cp.cost_no_tax AS costo, STRING_AGG(DISTINCT '#' || im.reference_id, ', ') AS en_tomas
           FROM inventory_movements im
           JOIN products p ON p.id = im.product_id
           LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = im.org_id
          WHERE im.reference_type = 'inventory_count' AND im.org_id = $3 AND ${RANGO('im.created_at')}
            -- Las conciliaciones (carga de existencia) no son merma: no se cuentan
            AND COALESCE(im.notes, '') NOT LIKE 'Conciliación toma #%'
          GROUP BY p.sku, p.name, categoria, cp.cost_no_tax
          ORDER BY neto ASC`,
        [from, to, orgId]
      );
      const data = rows.map(r => {
        const costo = r.costo == null ? null : n(r.costo);
        return {
          sku: r.sku, producto: r.name, categoria: r.categoria, tomas: r.tomas, en_tomas: r.en_tomas,
          faltante: -n(r.faltante), sobrante: n(r.sobrante), neto: n(r.neto), costo,
          valor_neto: costo == null ? null : r2(n(r.neto) * costo),
        };
      });
      const totals = sumar(data, ['faltante', 'sobrante', 'neto', 'valor_neto']);
      return {
        title: 'Diferencias en tomas de inventario',
        columns: [
          { key: 'sku', label: 'Código', type: 'text' },
          { key: 'producto', label: 'Producto', type: 'text' },
          { key: 'categoria', label: 'Categoría', type: 'text' },
          { key: 'tomas', label: 'Tomas con diferencia', type: 'int' },
          { key: 'en_tomas', label: 'Tomas', type: 'text' },
          { key: 'faltante', label: 'Piezas faltantes', type: 'num' },
          { key: 'sobrante', label: 'Piezas sobrantes', type: 'num' },
          { key: 'neto', label: 'Neto', type: 'num' },
          { key: 'costo', label: 'Costo actual', type: 'money' },
          { key: 'valor_neto', label: 'Valor neto', type: 'money' },
        ],
        rows: data, totals,
        kpis: [
          { label: 'Valor neto de diferencias', value: totals.valor_neto, type: 'money' },
          { label: 'Piezas faltantes', value: totals.faltante, type: 'num' },
          { label: 'Piezas sobrantes', value: totals.sobrante, type: 'num' },
          { label: 'Faltan en 2 o más tomas', value: data.filter(r => r.tomas >= 2 && r.neto < 0).length, type: 'int' },
        ],
        notes: 'Ajustes que hicieron las tomas finalizadas en el rango: existencia del sistema vs. lo contado. No incluye las tomas cuadradas con "Cuadrar existencia" (carga inicial). Los productos que faltan en varias tomas son candidatos a merma o robo.',
      };
    },

    // ==================== PRECIOS ====================
    'margenes': async (req) => {
      const orgId = Number(req.query.org_id) || 1;
      const minimo = req.query.margen_min != null ? n(req.query.margen_min) : 15;
      const soloProblemas = req.query.solo !== 'todos';
      const { rows } = await pool.query(
        `SELECT p.sku, p.name, COALESCE(NULLIF(TRIM(p.category), ''), 'SIN CATEGORÍA') AS categoria,
                cp.cost_no_tax AS costo, cp.price_with_tax AS precio, cp.tax_rate, cp.created_at AS fecha_precio,
                ${LOCAL('cp.created_at')} AS precio_desde,
                lc.unit_cost AS ultimo_costo, ${LOCAL('lc.purchase_date')} AS ultima_compra, lc.proveedor
           FROM products p
           JOIN organization_products op ON op.product_id = p.id AND op.org_id = $1 AND COALESCE(op.is_active, TRUE)
           JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = op.org_id
           LEFT JOIN LATERAL (
             SELECT pd.unit_cost, pu.purchase_date, pr.name AS proveedor
               FROM purchase_details pd JOIN purchases pu ON pu.id = pd.purchase_id LEFT JOIN providers pr ON pr.id = pu.provider_id
              WHERE pd.product_id = p.id AND pu.org_id = op.org_id
              ORDER BY pu.purchase_date DESC LIMIT 1) lc ON TRUE
          WHERE cp.price_with_tax > 0`,
        [orgId]
      );
      const data = rows.map(r => {
        const costo = n(r.costo);
        const precio = n(r.precio);
        const sinIva = r2(precio / (1 + n(r.tax_rate ?? 16) / 100));
        const util = r2(sinIva - costo);
        const margen = costo > 0 ? r2((util / costo) * 100) : null;
        const ult = r.ultimo_costo == null ? null : n(r.ultimo_costo);
        const subio = ult != null && costo > 0 && ult > costo + 0.005;
        const margenUlt = ult ? r2(((sinIva - ult) / ult) * 100) : null;
        let estado = 'OK';
        if (costo <= 0) estado = 'SIN COSTO';
        else if (util < 0) estado = 'PRECIO MENOR AL COSTO';
        else if (margen < minimo) estado = 'MARGEN BAJO';
        else if (subio && margenUlt != null && margenUlt < minimo) estado = 'COSTO SUBIÓ';
        return {
          sku: r.sku, producto: r.name, categoria: r.categoria, costo, precio, precio_sin_iva: sinIva, utilidad: util,
          margen, ultimo_costo: ult, ultima_compra: r.ultima_compra, proveedor: r.proveedor,
          margen_ultimo_costo: margenUlt, precio_desde: r.precio_desde, estado,
        };
      });
      const filtradas = (soloProblemas ? data.filter(r => r.estado !== 'OK') : data)
        .sort((a, b) => (a.margen ?? -1e9) - (b.margen ?? -1e9));
      const cuenta = (e) => data.filter(r => r.estado === e).length;
      return {
        title: 'Márgenes de precio',
        columns: [
          { key: 'estado', label: 'Estado', type: 'text' },
          { key: 'sku', label: 'Código', type: 'text' },
          { key: 'producto', label: 'Producto', type: 'text' },
          { key: 'categoria', label: 'Categoría', type: 'text' },
          { key: 'costo', label: 'Costo s/IVA', type: 'money' },
          { key: 'precio', label: 'Precio venta', type: 'money' },
          { key: 'precio_sin_iva', label: 'Precio s/IVA', type: 'money' },
          { key: 'utilidad', label: 'Utilidad', type: 'money' },
          { key: 'margen', label: 'Margen s/costo', type: 'pct' },
          { key: 'ultimo_costo', label: 'Último costo de compra', type: 'money' },
          { key: 'margen_ultimo_costo', label: 'Margen con último costo', type: 'pct' },
          { key: 'proveedor', label: 'Proveedor (última compra)', type: 'text' },
          { key: 'precio_desde', label: 'Precio vigente desde', type: 'datetime' },
        ],
        rows: filtradas, totals: {},
        kpis: [
          { label: 'Precio menor al costo', value: cuenta('PRECIO MENOR AL COSTO'), type: 'int' },
          { label: `Margen menor a ${minimo}%`, value: cuenta('MARGEN BAJO'), type: 'int' },
          { label: 'Costo subió (margen real bajo)', value: cuenta('COSTO SUBIÓ'), type: 'int' },
          { label: 'Sin costo', value: cuenta('SIN COSTO'), type: 'int' },
          { label: 'Productos revisados', value: data.length, type: 'int' },
        ],
        notes: `Margen = (precio sin IVA − costo) / costo. "Costo subió": la última compra costó más que el costo registrado y con ese costo el margen queda bajo ${minimo}%. Productos sin precio: ver Productos → Pendientes.`,
        sin_fechas: true,
      };
    },
  };

  // ============================================================
  // GET /api/reportes/:clave?from&to&org_id&warehouse_id&...
  // ============================================================
  router.get('/:clave', async (req, res, next) => {
    if (req.params.clave === 'reorden') return next();
    const fn = REPORTES[req.params.clave];
    if (!fn) return res.status(404).json({ error: 'Reporte no encontrado' });
    try {
      const { from, to } = params(req);
      const out = await fn(req);
      res.json({ from, to, generated_at: new Date().toLocaleString('sv-SE', { timeZone: TZ }).replace(' ', 'T'), ...out });
    } catch (err) {
      console.error(`[reportes/${req.params.clave}]`, err);
      res.status(500).json({ error: 'Error al generar el reporte' });
    }
  });

  // ============================================================
  // GET /api/reportes/reorden?org_id=1&warehouse_id=1&dias=30&cobertura=15&todos=0
  // Punto de reorden con sugerido de compra por proveedor.
  //   promedio diario = piezas vendidas en los últimos `dias` / `dias`
  //   días restantes  = existencia / promedio diario
  //   objetivo        = mínimo + promedio diario × `cobertura`
  //   sugerido        = objetivo − existencia (redondeado a cajas completas si se compra por caja)
  // Entra un producto si existencia <= mínimo o si le alcanza para menos días que la cobertura.
  // ============================================================
  router.get('/reorden', async (req, res) => {
    const orgId = Number(req.query.org_id) || 1;
    const warehouseId = Number(req.query.warehouse_id) || 1;
    const dias = Math.min(Math.max(Number(req.query.dias) || 30, 7), 180);
    const cobertura = Math.min(Math.max(Number(req.query.cobertura) || 15, 1), 90);
    const todos = req.query.todos === '1';
    try {
      const { rows } = await pool.query(
        `WITH vendidos AS (
            SELECT sd.product_id, SUM(sd.quantity - COALESCE(sd.returned_quantity, 0)) AS qty
              FROM sales s JOIN sale_details sd ON sd.sale_id = s.id
             WHERE s.org_id = $1 AND s.warehouse_id = $2 AND NOT COALESCE(s.is_cancelled, FALSE)
               AND s.created_at >= (NOW() AT TIME ZONE 'UTC') - ($3 || ' days')::interval
             GROUP BY sd.product_id
         )
         SELECT p.id, p.sku, p.name, COALESCE(NULLIF(TRIM(p.category), ''), 'SIN CATEGORÍA') AS categoria,
                COALESCE(p.pieces_per_box, 1) AS ppc, COALESCE(p.stock_alert_limit, 0) AS minimo,
                COALESCE(i.quantity, 0) AS existencia, COALESCE(v.qty, 0) AS vendidos,
                cp.cost_no_tax AS costo, cp.price_with_tax AS precio,
                prov.id AS proveedor_id, prov.name AS proveedor, prov.contact_phone AS telefono,
                lc.unit_cost AS ultimo_costo, ${LOCAL('lc.purchase_date')} AS ultima_compra
           FROM products p
           JOIN organization_products op ON op.product_id = p.id AND op.org_id = $1 AND COALESCE(op.is_active, TRUE)
           LEFT JOIN inventory i ON i.product_id = p.id AND i.org_id = $1 AND i.warehouse_id = $2
           LEFT JOIN vendidos v ON v.product_id = p.id
           LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = $1
           LEFT JOIN LATERAL (
             SELECT pr.id, pr.name, pr.contact_phone FROM provider_products pp JOIN providers pr ON pr.id = pp.provider_id
              WHERE pp.product_id = p.id AND pp.org_id = $1 ORDER BY pp.is_primary DESC, pp.created_at DESC LIMIT 1) prov ON TRUE
           LEFT JOIN LATERAL (
             SELECT pd.unit_cost, pu.purchase_date FROM purchase_details pd JOIN purchases pu ON pu.id = pd.purchase_id
              WHERE pd.product_id = p.id AND pu.org_id = $1 AND (prov.id IS NULL OR pu.provider_id = prov.id)
              ORDER BY pu.purchase_date DESC LIMIT 1) lc ON TRUE`,
        [orgId, warehouseId, String(dias)]
      );

      const items = [];
      for (const r of rows) {
        const existencia = n(r.existencia);
        const minimo = n(r.minimo);
        const vendidos = n(r.vendidos);
        const diario = vendidos / dias;
        const diasRestantes = diario > 0 ? Math.max(existencia, 0) / diario : null;
        const bajoMinimo = existencia <= minimo;
        const seAcaba = diasRestantes != null && diasRestantes < cobertura;
        if (!todos && !bajoMinimo && !seAcaba) continue;
        if (!todos && minimo === 0 && vendidos === 0) continue; // sin mínimo y sin ventas: no hay base para pedir

        const objetivo = minimo + diario * cobertura;
        let sugerido = Math.max(Math.ceil(objetivo - existencia), 0);
        const ppc = Math.max(n(r.ppc), 1);
        const cajas = ppc > 1 && sugerido > 0 ? Math.ceil(sugerido / ppc) : null;
        if (cajas) sugerido = cajas * ppc;
        const costoUnit = r.ultimo_costo != null ? n(r.ultimo_costo) : (r.costo != null ? n(r.costo) : null);
        items.push({
          sku: r.sku, producto: r.name, categoria: r.categoria,
          proveedor_id: r.proveedor_id, proveedor: r.proveedor || 'SIN PROVEEDOR', telefono: r.telefono,
          existencia, minimo, vendidos: r2(vendidos), promedio_diario: r2(diario),
          dias_restantes: diasRestantes == null ? null : r2(diasRestantes),
          urgencia: existencia <= 0 ? 'AGOTADO' : bajoMinimo ? 'BAJO MÍNIMO' : 'SE ACABA PRONTO',
          piezas_por_caja: ppc, sugerido, cajas, costo_unitario: costoUnit,
          importe: costoUnit == null ? null : r2(sugerido * costoUnit),
          ultima_compra: r.ultima_compra,
        });
      }
      const orden = { 'AGOTADO': 0, 'BAJO MÍNIMO': 1, 'SE ACABA PRONTO': 2 };
      items.sort((a, b) => a.proveedor.localeCompare(b.proveedor) || orden[a.urgencia] - orden[b.urgencia] || (a.dias_restantes ?? 0) - (b.dias_restantes ?? 0));

      const provs = new Map();
      for (const it of items) {
        const k = it.proveedor;
        const x = provs.get(k) || { proveedor_id: it.proveedor_id, proveedor: k, telefono: it.telefono, productos: 0, agotados: 0, piezas: 0, importe: 0, sin_costo: 0 };
        x.productos += 1;
        if (it.existencia <= 0) x.agotados += 1;
        x.piezas += it.sugerido;
        if (it.importe == null) x.sin_costo += 1; else x.importe += it.importe;
        provs.set(k, x);
      }
      res.json({
        params: { dias, cobertura, todos },
        generated_at: new Date().toLocaleString('sv-SE', { timeZone: TZ }).replace(' ', 'T'),
        resumen: {
          productos: items.length,
          agotados: items.filter(i => i.urgencia === 'AGOTADO').length,
          bajo_minimo: items.filter(i => i.urgencia === 'BAJO MÍNIMO').length,
          se_acaban: items.filter(i => i.urgencia === 'SE ACABA PRONTO').length,
          importe: r2(items.reduce((a, i) => a + (i.importe || 0), 0)),
        },
        proveedores: [...provs.values()].map(p => ({ ...p, importe: r2(p.importe) })).sort((a, b) => b.importe - a.importe),
        items,
      });
    } catch (err) {
      console.error('[reportes/reorden]', err);
      res.status(500).json({ error: 'Error al calcular el punto de reorden' });
    }
  });

  return router;
};
