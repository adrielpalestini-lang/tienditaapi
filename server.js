const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());

// Configuración de conexión a Azure Postgres (tienditabd: toma de inventario)
const pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: 5432,
    ssl: { rejectUnauthorized: false } // Requerido para Azure
});

// ✅ NUEVO: conexión a comercialdb (productos, proveedores, compras, precios, existencias)
// Mismo servidor de Azure, otra base de datos.
const poolComercial = new Pool({
    user: process.env.DB_USER_COMERCIAL || process.env.DB_USER,
    host: process.env.DB_HOST_COMERCIAL || process.env.DB_HOST,
    database: process.env.DB_NAME_COMERCIAL || 'comercialdb',
    password: process.env.DB_PASSWORD_COMERCIAL || process.env.DB_PASSWORD,
    port: 5432,
    ssl: { rejectUnauthorized: false }
});

// ✅ NUEVO: rutas de recepción de compras → /api/reception/...
const receptionRoutes = require('./routes/reception.routes');
// poolComercial → compras/precios | pool → existencia oficial (toma de inventario)
app.use('/api/reception', receptionRoutes(poolComercial, pool));

// --- 1. ESTADO DE LA CORRIDA ---
app.get('/estado-corrida', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, activa FROM corridas ORDER BY id DESC LIMIT 1');
        if (result.rows.length > 0 && result.rows[0].activa) {
            res.json({ activa: true, id_corrida: result.rows[0].id });
        } else {
            res.json({ activa: false });
        }
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- 2. INICIAR CORRIDA ---
app.post('/iniciar-corrida', async (req, res) => {
    try {
        await pool.query('UPDATE corridas SET activa = FALSE WHERE activa = TRUE');
        await pool.query('INSERT INTO corridas (activa) VALUES (TRUE)');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- 3. FINALIZAR CORRIDA ---
// ✅ MODIFICADO: al finalizar, la existencia de cada producto (comercialdb.inventory)
//    se actualiza a lo que se contó en la toma, y queda un movimiento de ajuste con la diferencia.
app.post('/finalizar-corrida', async (req, res) => {
    try {
        const act = await pool.query('SELECT id FROM corridas WHERE activa = TRUE ORDER BY id DESC LIMIT 1');
        if (!act.rows.length) return res.json({ success: true, mensaje: 'No había toma activa' });
        const corridaId = act.rows[0].id;

        // Aplica el conteo y cierra la corrida (si algo falla, no se cierra)
        const resumen = await aplicarConteo(corridaId, true);
        res.json({ success: true, corrida_id: corridaId, ...resumen });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ✅ NUEVO: volver a aplicar una toma ya cerrada (por ejemplo, la última antes de este cambio)
app.post('/aplicar-corrida/:id', async (req, res) => {
    try {
        const resumen = await aplicarConteo(Number(req.params.id), false);
        res.json({ success: true, corrida_id: Number(req.params.id), ...resumen });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------- Aplica lo contado en una toma a la existencia (comercialdb.inventory) ----------
const INV_ORG_ID = Number(process.env.INV_ORG_ID) || 1;                     // organización de la tienda
const INV_WAREHOUSE_DEFAULT = Number(process.env.INV_WAREHOUSE_DEFAULT) || 1; // almacén si el nombre no coincide
const INV_USER_ID = process.env.INV_USER_ID ? Number(process.env.INV_USER_ID) : null;

async function aplicarConteo(corridaId, cerrarCorrida) {
    // 1. Totales contados por código y almacén (incluye lo sumado por Recepción en esa toma)
    const conteo = await pool.query(`
        SELECT codigo, almacen, SUM(cantidad) AS total
          FROM inventario
         WHERE id_corrida = $1
         GROUP BY codigo, almacen
    `, [corridaId]);

    const client = await poolComercial.connect();
    try {
        await client.query('BEGIN');

        // 2. Almacenes: el nombre de Inventario se empata con warehouses.name (sin importar mayúsculas)
        const whs = await client.query('SELECT id, name FROM warehouses WHERE org_id = $1', [INV_ORG_ID]);
        const whPorNombre = new Map(whs.rows.map(w => [String(w.name).trim().toUpperCase(), w.id]));
        const almacenesSinEmpatar = new Set();

        // Suma por (código, almacén del POS): si varios almacenes de Inventario caen en el mismo, se suman
        const porProductoAlmacen = new Map();
        for (const r of conteo.rows) {
            const nombreAlm = String(r.almacen || '').trim().toUpperCase();
            let whId = whPorNombre.get(nombreAlm);
            if (!whId) { whId = INV_WAREHOUSE_DEFAULT; almacenesSinEmpatar.add(r.almacen); }
            const key = `${String(r.codigo).trim()}|${whId}`;
            porProductoAlmacen.set(key, (porProductoAlmacen.get(key) || 0) + Number(r.total));
        }

        // 3. Productos del POS por código
        const codigos = [...new Set(conteo.rows.map(r => String(r.codigo).trim()))];
        const prods = await client.query('SELECT id, sku FROM products WHERE sku = ANY($1::varchar[])', [codigos]);
        const prodPorSku = new Map(prods.rows.map(p => [String(p.sku).trim(), p.id]));
        const sinProducto = new Set();


        
        // 3b. ✅ NUEVO: los productos contados que no existen en el POS se dan de alta (SIN precio)
        //     con el nombre que tienen en Inventario, para que su existencia no se pierda.
        const faltantes = codigos.filter(c => !prodPorSku.has(c));
        const creadosSinPrecio = [];
        if (faltantes.length) {
            const nombres = await pool.query(`
                SELECT c.codigo,
                       COALESCE(
                         (SELECT nombre FROM productos  WHERE codigo = c.codigo LIMIT 1),
                         (SELECT nombre FROM inventario WHERE codigo = c.codigo AND id_corrida = $2
                           ORDER BY fecha DESC NULLS LAST LIMIT 1),
                         c.codigo
                       ) AS nombre
                  FROM unnest($1::varchar[]) AS c(codigo)
            `, [faltantes, corridaId]);

            for (const n of nombres.rows) {
                const sku = String(n.codigo).trim();
                const nombre = String(n.nombre).trim().slice(0, 150); // products.name es varchar(150)
                const ins = await client.query(
                    `INSERT INTO products (sku, name) VALUES ($1, $2)
                     ON CONFLICT (sku) DO NOTHING
                     RETURNING id`,
                    [sku, nombre]
                );
                const id = ins.rows.length
                    ? ins.rows[0].id
                    : (await client.query('SELECT id FROM products WHERE sku = $1', [sku])).rows[0].id;
                prodPorSku.set(sku, id);
                creadosSinPrecio.push({ codigo: sku, nombre });
            }
        }

        // 3c. Todos los productos contados quedan activos en la organización (sin esto no se ven en el POS)
        const idsContados = [...new Set(codigos.map(c => prodPorSku.get(c)).filter(Boolean))];
        if (idsContados.length) {
            await client.query(
                `INSERT INTO organization_products (org_id, product_id, is_active)
                 SELECT $1, unnest($2::int[]), TRUE
                 ON CONFLICT (org_id, product_id) DO NOTHING`,
                [INV_ORG_ID, idsContados]
            );
        }

        let actualizados = 0, sinCambio = 0;
        for (const [key, contado] of porProductoAlmacen) {
            const [sku, whIdStr] = key.split('|');
            const whId = Number(whIdStr);
            const productId = prodPorSku.get(sku);
            if (!productId) { sinProducto.add(sku); continue; }

            const inv = await client.query(
                `SELECT quantity FROM inventory WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3 FOR UPDATE`,
                [INV_ORG_ID, whId, productId]
            );
            const antes = inv.rows.length ? Number(inv.rows[0].quantity) : 0;
            const diferencia = contado - antes;
            if (inv.rows.length && diferencia === 0) { sinCambio++; continue; }

            if (inv.rows.length) {
                await client.query(
                    `UPDATE inventory SET quantity = $1, last_update = NOW()
                      WHERE org_id = $2 AND warehouse_id = $3 AND product_id = $4`,
                    [contado, INV_ORG_ID, whId, productId]
                );
            } else {
                await client.query(
                    `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity, last_update)
                     VALUES ($1, $2, $3, $4, NOW())`,
                    [INV_ORG_ID, whId, productId, contado]
                );
            }

            await client.query(
                `INSERT INTO inventory_movements
                   (org_id, warehouse_id, product_id, movement_type, quantity, quantity_before, quantity_after,
                    reference_type, reference_id, user_id, notes)
                 VALUES ($1, $2, $3, 'ajuste', $4, $5, $6, 'inventory_count', $7, $8, $9)`,
                [INV_ORG_ID, whId, productId, Math.abs(diferencia), antes, contado, corridaId, INV_USER_ID,
                 `Toma de inventario #${corridaId}: contado ${contado} (${diferencia >= 0 ? 'sobrante' : 'faltante'} ${Math.abs(diferencia)})`]
            );
            actualizados++;
        }

        // 4. Cierra la corrida solo si todo lo anterior salió bien
        if (cerrarCorrida) {
            await pool.query('UPDATE corridas SET activa = FALSE, fecha_fin = CURRENT_TIMESTAMP WHERE id = $1', [corridaId]);
        }
        await client.query('COMMIT');

        return {
            productos_actualizados: actualizados,
            productos_sin_cambio: sinCambio,
            // Contados pero sin registro en el POS (dar de alta por Recepción para que tengan precio y existencia)
                        // Productos contados que no existían en el POS: se dieron de alta SIN precio
            // (el POS no los vende hasta que se les ponga precio en Recepción o en el dashboard)
            productos_nuevos_sin_precio: creadosSinPrecio,
            codigos_sin_producto_en_pos: [...sinProducto], // debería quedar vacío
            // Nombres de almacén que no existen en warehouses: se aplicaron al almacén por defecto
            almacenes_sin_empatar: [...almacenesSinEmpatar],
        };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

// En server.js de la API de inventario, justo DEBAJO de esta línea que ya tienes:
//   app.use('/api/reception', receptionRoutes(poolComercial, pool));
// agrega:

const catalogRoutes = require('./routes/catalog.routes');
app.use('/api/catalog', catalogRoutes(poolComercial, pool));

const clientesRoutes = require('./routes/clientes.routes');
app.use('/api/clientes', clientesRoutes(poolComercial));
const ventasRoutes = require('./routes/ventas.routes');
app.use('/api/ventas', ventasRoutes(poolComercial));

// En server.js de la API de inventario, DEBAJO de esta línea que ya tienes:
//   app.use('/api/ventas', ventasRoutes(poolComercial));
// agrega (ojo: aquí va primero `pool` = tienditabd y luego `poolComercial`):

const tomasRoutes = require('./routes/tomas.routes');
app.use('/api/tomas', tomasRoutes(pool, poolComercial));


const reportesRoutes = require('./routes/reportes.routes');
app.use('/api/reportes', reportesRoutes(poolComercial));


// --- 4. BUSCAR POR NOMBRE ---
app.get('/buscar-nombre', async (req, res) => {
    const term = req.query.q;
    try {
        const result = await pool.query(
            'SELECT codigo, nombre FROM productos WHERE nombre ILIKE $1 LIMIT 15',
            [`%${term}%`] // ILIKE es para búsqueda que ignora mayúsculas/minúsculas
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- 5. CONSULTAR CÓDIGO / DUPLICADO ---
app.get('/consultar/:codigo/:almacen', async (req, res) => {
    const { codigo, almacen } = req.params;
    try {
        // Buscar en catálogo
        const prod = await pool.query('SELECT nombre FROM productos WHERE codigo = $1', [codigo]);
        if (prod.rows.length === 0) return res.json({ existe: false });

        // Buscar duplicado en la corrida actual
        const dup = await pool.query(`
            SELECT usuario FROM inventario
            WHERE codigo = $1 AND almacen = $2
            AND id_corrida = (SELECT id FROM corridas WHERE activa = TRUE ORDER BY id DESC LIMIT 1)
        `, [codigo, almacen]);

        res.json({
            existe: true,
            nombre: prod.rows[0].nombre,
            repetido: dup.rows.length > 0,
            mensajeRepetido: dup.rows.length > 0 ? `Ya registrado por ${dup.rows[0].usuario}` : ""
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- 6. GUARDAR CAPTURA ---
// ✅ MODIFICADO: si es_nuevo = true, también da de alta el producto en el catálogo (productos)
//    para que en las siguientes tomas ya se reconozca.
app.post('/guardar', async (req, res) => {
    const { codigo, nombre, cantidad, almacen, usuario, es_nuevo } = req.body;
    const cod = String(codigo || '').trim();
    const nom = String(nombre || '').trim();
    if (!cod || !almacen || !(Number(cantidad) > 0))
        return res.status(400).json({ error: 'Datos incompletos' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const corr = await client.query('SELECT id FROM corridas WHERE activa = TRUE ORDER BY id DESC LIMIT 1');
        const idCorrida = corr.rows.length ? corr.rows[0].id : null;

        // Alta en catálogo (solo si no existe ya ese código)
        let altaCatalogo = false;
        if (es_nuevo && nom) {
            const ins = await client.query(`
                INSERT INTO productos (codigo, nombre, id_corrida_alta, fecha_alta)
                SELECT $1, $2, $3, NOW()
                WHERE NOT EXISTS (SELECT 1 FROM productos WHERE codigo::text = $4)
            `, [cod, nom, idCorrida, cod]);
            altaCatalogo = ins.rowCount > 0;
        }

        // Siempre con el nombre del catálogo (el reporte agrupa por código + nombre)
        const cat = await client.query('SELECT nombre FROM productos WHERE codigo::text = $1 LIMIT 1', [cod]);
        const nombreFinal = cat.rows.length ? cat.rows[0].nombre : nom;

        await client.query(`
            INSERT INTO inventario (codigo, nombre, cantidad, almacen, usuario, id_corrida)
            VALUES ($1, $2, $3, $4, $5, $6)
        `, [cod, nombreFinal, cantidad, almacen, usuario, idCorrida]);

        await client.query('COMMIT');
        res.json({ success: true, alta_catalogo: altaCatalogo });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// --- 7. BORRAR / RESETEAR ---
app.post('/borrar-captura', async (req, res) => {
    const { codigo, almacen } = req.body;
    try {
        await pool.query(`
            DELETE FROM inventario
            WHERE codigo = $1 AND almacen = $2
            AND id_corrida = (SELECT id FROM corridas WHERE activa = TRUE ORDER BY id DESC LIMIT 1)
        `, [codigo, almacen]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// --- ENDPOINT DE EXPORTACIÓN CORREGIDO (AGRUPADO POR ALMACÉN Y SUMA USUARIOS) ---
app.get('/exportar-csv/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT
                i.almacen,
                i.codigo,
                i.nombre,
                SUM(i.cantidad) as cantidad_total,
                STRING_AGG(DISTINCT i.usuario, ', ') as usuarios_lista,
                MAX(i.fecha) as fecha_final,
                -- ✅ MODIFICADO: NUEVO si no está en el catálogo o si se dio de alta en ESTA toma
                CASE WHEN p.codigo IS NULL OR p.id_corrida_alta = $1 THEN 'SÍ' ELSE 'NO' END as es_nuevo
            FROM inventario i
            LEFT JOIN productos p ON i.codigo = p.codigo
            WHERE i.id_corrida = $1
            GROUP BY i.almacen, i.codigo, i.nombre, p.codigo, p.id_corrida_alta
            ORDER BY es_nuevo ASC, i.almacen ASC, i.nombre ASC
        `, [id]);

        const header = "Almacen,Codigo,Nombre,Cantidad Total,Usuarios,Ultimo Registro,Nuevo en Sistema\n";

        const rows = result.rows.map(r => {
            const fechaFormateada = r.fecha_final ? new Date(r.fecha_final).toISOString().replace(/T/, ' ').replace(/\..+/, '') : '---';
            const codigoExcel = `="${r.codigo}"`; // Evita el +E12
            const nombreFinal = r.es_nuevo === 'SÍ' ? `[ALTA POS] ${r.nombre}` : r.nombre;

            return `${r.almacen},${codigoExcel},"${nombreFinal.replace(/"/g, '""')}",${r.cantidad_total},"${r.usuarios_lista}",${fechaFormateada},${r.es_nuevo}`;
        }).join("\n");

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename=inventario_gdl_${id}.csv`);
        res.status(200).send('﻿' + header + rows);
    } catch (err) { res.status(500).send("Error al generar reporte"); }
});


// --- CRUD USUARIOS ---
app.get('/usuarios-list', async (req, res) => {
    const result = await pool.query('SELECT * FROM usuarios_app ORDER BY nombre ASC');
    res.json(result.rows);
});

app.post('/usuarios-add', async (req, res) => {
    const { nombre } = req.body;
    await pool.query('INSERT INTO usuarios_app (nombre) VALUES ($1)', [nombre]);
    res.json({ success: true });
});

app.post('/usuarios-delete', async (req, res) => {
    const { id } = req.body;
    await pool.query('DELETE FROM usuarios_app WHERE id = $1', [id]);
    res.json({ success: true });
});

// --- CRUD ALMACENES ---
app.get('/almacenes-list', async (req, res) => {
    const result = await pool.query('SELECT * FROM almacenes_app ORDER BY nombre ASC');
    res.json(result.rows);
});

app.post('/almacenes-add', async (req, res) => {
    const { nombre } = req.body;
    await pool.query('INSERT INTO almacenes_app (nombre) VALUES ($1)', [nombre]);
    res.json({ success: true });
});

app.post('/almacenes-delete', async (req, res) => {
    const { id } = req.body;
    await pool.query('DELETE FROM almacenes_app WHERE id = $1', [id]);
    res.json({ success: true });
});


// --- 8. EXPORTAR DATOS ---
app.get('/exportar-final', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT i.*, c.fecha_inicio as inicio_inventario
            FROM inventario i
            JOIN corridas c ON i.id_corrida = c.id
            WHERE i.id_corrida = (SELECT id FROM corridas ORDER BY id DESC LIMIT 1)
        `);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});


app.get('/corridas', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, fecha_inicio, activa FROM corridas ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- MODIFICADO: CONSULTAR TODO DE UNA CORRIDA ESPECÍFICA ---
app.get('/consultar-todo/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT
                usuario,
                almacen,
                codigo,
                nombre,
                SUM(cantidad) as cantidad,
                MAX(fecha) as fecha
            FROM inventario
            WHERE id_corrida = $1
            GROUP BY usuario, almacen, codigo, nombre
            ORDER BY fecha DESC
        `, [id]);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`🚀 Postgres API lista en puerto ${PORT}`));