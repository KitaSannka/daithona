/* =====================================================
   DAITHONA - server.js (v2.0 Completo)
   Backend permanente con PostgreSQL (Neon), validación
   binaria de imágenes (magic bytes), tokens anónimos,
   privacidad, moderación y mensajes privados (MP).
   ===================================================== */

const express = require('express');
const { Pool } = require('pg');
const multer = require('multer');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// La clave administrativa se lee exclusivamente desde variables de entorno (sin secretos hardcodeados)
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();

// 1. Conexión a PostgreSQL (Neon) con manejo de errores de pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
  console.error('Error inesperado en el pool de PostgreSQL:', err.message);
});

// 2. Limitador de tasa (Rate Limiter) en memoria para prevenir spam y fuerza bruta
const cubetasRateLimit = new Map();

function crearRateLimiter(ventanaMs, maxPeticiones, mensajeError) {
  return (req, res, next) => {
    const ip = req.headers['x-forwarded-for']
      ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
      : (req.socket && req.socket.remoteAddress) || 'desconocida';
    const token = String(req.headers['x-user-token'] || '').slice(0, 32);
    const clave = `${req.path}:${ip}:${token}`;
    const ahora = Date.now();

    let registro = cubetasRateLimit.get(clave);
    if (!registro || ahora > registro.expira) {
      registro = { conteo: 0, expira: ahora + ventanaMs };
    }
    registro.conteo += 1;
    cubetasRateLimit.set(clave, registro);

    if (registro.conteo > maxPeticiones) {
      return res.status(429).json({ error: mensajeError });
    }
    next();
  };
}

// Limpieza periódica de cubetas expiradas cada 5 minutos
setInterval(() => {
  const ahora = Date.now();
  for (const [clave, valor] of cubetasRateLimit.entries()) {
    if (ahora > valor.expira) cubetasRateLimit.delete(clave);
  }
}, 5 * 60 * 1000).unref();

const limitadorPublicar = crearRateLimiter(60 * 1000, 12, 'Estás publicando demasiado rápido. Espera unos segundos.');
const limitadorMP = crearRateLimiter(30 * 1000, 25, 'Demasiados mensajes seguidos. Espera un momento.');
const limitadorAdmin = crearRateLimiter(60 * 1000, 8, 'Demasiados intentos de administrador. Espera 1 minuto.');

// 3. Validación real de imágenes mediante Magic Bytes (no confía solo en el MIME del navegador)
function detectarTipoImagenReal(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // GIF: GIF87a o GIF89a
  const header6 = buffer.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') {
    return 'image/gif';
  }

  // WEBP: RIFF....WEBP
  const riff = buffer.subarray(0, 4).toString('ascii');
  const webp = buffer.subarray(8, 12).toString('ascii');
  if (riff === 'RIFF' && webp === 'WEBP') {
    return 'image/webp';
  }

  return null;
}

function archivoADataUrlSegura(file) {
  if (!file || !file.buffer) return { error: null, dataUrl: null };
  const mimeReal = detectarTipoImagenReal(file.buffer);
  if (!mimeReal) {
    return {
      error: 'El archivo no es una imagen válida (solo se aceptan JPG, PNG, WEBP o GIF reales).',
      dataUrl: null
    };
  }
  return {
    error: null,
    dataUrl: `data:${mimeReal};base64,${file.buffer.toString('base64')}`
  };
}

// Configuración de Multer en memoria (máx. 2 MB)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }
});

// 4. Migraciones no destructivas de PostgreSQL (preserva todos los datos existentes en Neon)
async function inicializarBD() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS secuencia (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ultimo_no INTEGER NOT NULL
    )
  `);
  await pool.query(`INSERT INTO secuencia (id, ultimo_no) VALUES (1, 0) ON CONFLICT (id) DO NOTHING`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tableros (
      no INTEGER PRIMARY KEY,
      titulo TEXT NOT NULL UNIQUE,
      descripcion TEXT NOT NULL,
      nombre TEXT NOT NULL,
      autor_id TEXT NOT NULL,
      autor_token TEXT NOT NULL,
      thumb TEXT,
      fecha TEXT NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS posts (
      no INTEGER PRIMARY KEY,
      tablero INTEGER REFERENCES tableros(no) ON DELETE CASCADE,
      titulo TEXT NOT NULL,
      contenido TEXT NOT NULL,
      nombre TEXT NOT NULL,
      autor_id TEXT NOT NULL,
      autor_token TEXT NOT NULL,
      thumb TEXT,
      fecha TEXT NOT NULL,
      bump TEXT NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS respuestas (
      no INTEGER PRIMARY KEY,
      post_no INTEGER NOT NULL REFERENCES posts(no) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      autor_id TEXT NOT NULL,
      autor_token TEXT NOT NULL,
      contenido TEXT NOT NULL,
      imagen TEXT,
      fecha TEXT NOT NULL,
      padre INTEGER REFERENCES respuestas(no) ON DELETE SET NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios_privacidad (
      user_id TEXT PRIMARY KEY,
      ocultar_mp BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS solicitudes (
      id SERIAL PRIMARY KEY,
      de_id TEXT NOT NULL,
      de_nombre TEXT NOT NULL,
      para_id TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'pendiente',
      fecha TEXT NOT NULL,
      UNIQUE(de_id, para_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mensajes_privados (
      id SERIAL PRIMARY KEY,
      de_id TEXT NOT NULL,
      para_id TEXT NOT NULL,
      contenido TEXT NOT NULL,
      imagen TEXT,
      fecha TEXT NOT NULL
    )
  `);

  // Columnas e índices adicionales compatibles con tablas previas
  await pool.query(`ALTER TABLE mensajes_privados ADD COLUMN IF NOT EXISTS imagen TEXT`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_posts_bump ON posts (bump DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_posts_tablero ON posts (tablero)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_respuestas_post_no ON respuestas (post_no, no ASC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mp_participantes ON mensajes_privados (de_id, para_id, id DESC)`);

  console.log('Base de datos PostgreSQL (Neon) verificada sin pérdida de datos.');
}

async function obtenerSiguienteNo() {
  const res = await pool.query('UPDATE secuencia SET ultimo_no = ultimo_no + 1 WHERE id = 1 RETURNING ultimo_no');
  return res.rows[0].ultimo_no;
}

// Convierte el token secreto en un ID público corto de 5 caracteres
function tokenAIdPublico(token) {
  if (!token || typeof token !== 'string') return null;
  const limpio = token.trim();
  if (limpio.length < 16 || limpio.length > 128) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(limpio)) return null;
  return crypto.createHash('sha256').update('daithona_salt_' + limpio).digest('hex').slice(0, 5);
}

// Comparación en tiempo constante para evitar timing attacks
function esAdminValido(req) {
  if (!ADMIN_KEY) return false;
  const clave = String(req.headers['x-admin-key'] || (req.body && req.body.adminKey) || '').trim();
  if (!clave) return false;
  const bufA = Buffer.from(clave, 'utf8');
  const bufB = Buffer.from(ADMIN_KEY, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// 5. Middlewares globales y cabeceras básicas de seguridad
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(express.json({ limit: '64kb' }));
app.use(express.static(__dirname));

// 6. Rutas de Administrador y Privacidad
app.post('/api/admin/verificar', limitadorAdmin, (req, res) => {
  if (!ADMIN_KEY) {
    return res.status(503).json({
      error: 'La variable ADMIN_KEY no está configurada en el servidor.'
    });
  }
  if (esAdminValido(req)) return res.json({ ok: true });
  return res.status(401).json({ error: 'Clave de administrador incorrecta.' });
});

app.post('/api/usuario/privacidad', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token de sesión inválido.' });

    const ocultar = Boolean(req.body.ocultar);
    await pool.query(
      `INSERT INTO usuarios_privacidad (user_id, ocultar_mp)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET ocultar_mp = $2`,
      [miId, ocultar]
    );
    res.json({ ok: true, ocultar_mp: ocultar });
  } catch (err) {
    console.error('Error en privacidad:', err);
    res.status(500).json({ error: 'No se pudo actualizar la privacidad.' });
  }
});

// 7. Obtener datos públicos del foro (sin exponer tokens ni IDs públicos de autores)
app.get('/api/datos', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);

    const [privRes, tabRes, postRes, respRes] = await Promise.all([
      pool.query('SELECT user_id, ocultar_mp FROM usuarios_privacidad'),
      pool.query('SELECT no, titulo, descripcion, nombre, autor_id, thumb, fecha FROM tableros ORDER BY no DESC'),
      pool.query('SELECT no, tablero, titulo, contenido, nombre, autor_id, thumb, fecha, bump FROM posts ORDER BY bump DESC'),
      pool.query('SELECT no, post_no, nombre, autor_id, contenido, imagen, fecha, padre FROM respuestas ORDER BY no ASC')
    ]);

    const ocultarMap = {};
    privRes.rows.forEach((u) => {
      if (u.ocultar_mp) ocultarMap[u.user_id] = true;
    });

    const mapaRespuestas = {};
    respRes.rows.forEach((r) => {
      if (!mapaRespuestas[r.post_no]) mapaRespuestas[r.post_no] = [];
      const esMio = Boolean(miId && r.autor_id === miId);
      const permiteMp = Boolean(!ocultarMap[r.autor_id] && (!miId || r.autor_id !== miId));
      mapaRespuestas[r.post_no].push({
        no: r.no,
        nombre: r.nombre,
        es_mio: esMio,
        permite_mp: permiteMp,
        contenido: r.contenido,
        imagen: r.imagen,
        fecha: r.fecha,
        padre: r.padre
      });
    });

    const tablerosSeguros = tabRes.rows.map((t) => ({
      no: t.no,
      titulo: t.titulo,
      descripcion: t.descripcion,
      nombre: t.nombre,
      es_mio: Boolean(miId && t.autor_id === miId),
      permite_mp: Boolean(!ocultarMap[t.autor_id] && (!miId || t.autor_id !== miId)),
      thumb: t.thumb,
      fecha: t.fecha
    }));

    const postsCompletos = postRes.rows.map((p) => ({
      no: p.no,
      tablero: p.tablero,
      titulo: p.titulo,
      contenido: p.contenido,
      nombre: p.nombre,
      es_mio: Boolean(miId && p.autor_id === miId),
      permite_mp: Boolean(!ocultarMap[p.autor_id] && (!miId || p.autor_id !== miId)),
      thumb: p.thumb,
      fecha: p.fecha,
      bump: p.bump,
      respuestas: mapaRespuestas[p.no] || []
    }));

    res.json({ tableros: tablerosSeguros, posts: postsCompletos });
  } catch (err) {
    console.error('Error al cargar /api/datos:', err);
    res.status(500).json({ error: 'Error al cargar los datos del foro.' });
  }
});

// Crear tablero
app.post('/api/tableros', limitadorPublicar, upload.single('thumbnail'), async (req, res) => {
  try {
    const token = req.headers['x-user-token'];
    const autorId = tokenAIdPublico(token);
    if (!autorId) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const titulo = (req.body.titulo || '').trim().slice(0, 100);
    const descripcion = (req.body.contenido || '').trim().slice(0, 2000);
    const nombre = (req.body.nombre || '').trim().slice(0, 30) || 'anónimo';

    if (!titulo || !descripcion) {
      return res.status(400).json({ error: 'El título y la descripción son obligatorios.' });
    }

    const existente = await pool.query(
      'SELECT no FROM tableros WHERE LOWER(TRIM(titulo)) = LOWER(TRIM($1))',
      [titulo]
    );
    if (existente.rows.length > 0) {
      return res.status(409).json({ error: 'Ya existe un tablero con ese nombre.' });
    }

    const imgCheck = archivoADataUrlSegura(req.file);
    if (imgCheck.error) return res.status(400).json({ error: imgCheck.error });

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();

    await pool.query(
      'INSERT INTO tableros (no, titulo, descripcion, nombre, autor_id, autor_token, thumb, fecha) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [no, titulo, descripcion, nombre, autorId, token, imgCheck.dataUrl, fecha]
    );

    res.status(201).json({
      no, titulo, descripcion, nombre, es_mio: true, permite_mp: false, thumb: imgCheck.dataUrl, fecha
    });
  } catch (err) {
    console.error('Error al crear tablero:', err);
    res.status(500).json({ error: 'No se pudo crear el tablero.' });
  }
});

// Borrar tablero (solo creador o admin)
app.delete('/api/tableros/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de tablero inválido.' });

    const token = req.headers['x-user-token'];
    const tabRes = await pool.query('SELECT autor_token FROM tableros WHERE no = $1', [no]);
    const tablero = tabRes.rows[0];
    if (!tablero) return res.status(404).json({ error: 'El tablero no existe.' });

    if (tablero.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este tablero.' });
    }

    await pool.query('DELETE FROM tableros WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al borrar tablero:', err);
    res.status(500).json({ error: 'Error al borrar el tablero.' });
  }
});

// Crear publicación
app.post('/api/posts', limitadorPublicar, upload.single('thumbnail'), async (req, res) => {
  try {
    const token = req.headers['x-user-token'];
    const autorId = tokenAIdPublico(token);
    if (!autorId) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const titulo = (req.body.titulo || '').trim().slice(0, 100);
    const contenido = (req.body.contenido || '').trim().slice(0, 5000);
    const nombre = (req.body.nombre || '').trim().slice(0, 30) || 'anónimo';
    const tablero = req.body.tablero ? parseInt(req.body.tablero, 10) : null;

    if (!titulo || !contenido) {
      return res.status(400).json({ error: 'El título y el contenido son obligatorios.' });
    }

    if (tablero) {
      const tabExiste = await pool.query('SELECT no FROM tableros WHERE no = $1', [tablero]);
      if (tabExiste.rows.length === 0) return res.status(404).json({ error: 'El tablero indicado no existe.' });
    }

    const imgCheck = archivoADataUrlSegura(req.file);
    if (imgCheck.error) return res.status(400).json({ error: imgCheck.error });

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();

    await pool.query(
      'INSERT INTO posts (no, tablero, titulo, contenido, nombre, autor_id, autor_token, thumb, fecha, bump) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [no, tablero, titulo, contenido, nombre, autorId, token, imgCheck.dataUrl, fecha, fecha]
    );

    res.status(201).json({
      no, tablero, titulo, contenido, nombre, es_mio: true, permite_mp: false, thumb: imgCheck.dataUrl, fecha, bump: fecha, respuestas: []
    });
  } catch (err) {
    console.error('Error al crear post:', err);
    res.status(500).json({ error: 'No se pudo publicar el post.' });
  }
});

// Borrar publicación (solo autor o admin)
app.delete('/api/posts/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de publicación inválido.' });

    const token = req.headers['x-user-token'];
    const postRes = await pool.query('SELECT autor_token FROM posts WHERE no = $1', [no]);
    const post = postRes.rows[0];
    if (!post) return res.status(404).json({ error: 'La publicación no existe.' });

    if (post.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar esta publicación.' });
    }

    await pool.query('DELETE FROM posts WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al borrar post:', err);
    res.status(500).json({ error: 'Error al borrar la publicación.' });
  }
});

// Responder a un hilo
app.post('/api/posts/:no/respuestas', limitadorPublicar, upload.single('imagen'), async (req, res) => {
  try {
    const token = req.headers['x-user-token'];
    const autorId = tokenAIdPublico(token);
    if (!autorId) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const postNo = parseInt(req.params.no, 10);
    if (!postNo) return res.status(400).json({ error: 'Hilo no válido.' });

    const contenido = (req.body.comentario || '').trim().slice(0, 3000);
    const nombre = (req.body.nombre || '').trim().slice(0, 30) || 'anónimo';
    let padre = req.body.padre ? parseInt(req.body.padre, 10) : null;

    if (!contenido) {
      return res.status(400).json({ error: 'El comentario no puede estar vacío.' });
    }

    const post = await pool.query('SELECT no FROM posts WHERE no = $1', [postNo]);
    if (post.rows.length === 0) return res.status(404).json({ error: 'El hilo no existe.' });

    if (padre) {
      const respPadre = await pool.query(
        'SELECT no, padre FROM respuestas WHERE no = $1 AND post_no = $2',
        [padre, postNo]
      );
      if (respPadre.rows.length === 0 || respPadre.rows[0].padre !== null) padre = null;
    }

    const imgCheck = archivoADataUrlSegura(req.file);
    if (imgCheck.error) return res.status(400).json({ error: imgCheck.error });

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();

    await pool.query(
      'INSERT INTO respuestas (no, post_no, nombre, autor_id, autor_token, contenido, imagen, fecha, padre) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [no, postNo, nombre, autorId, token, contenido, imgCheck.dataUrl, fecha, padre]
    );

    await pool.query('UPDATE posts SET bump = $1 WHERE no = $2', [fecha, postNo]);

    res.status(201).json({
      no, nombre, es_mio: true, permite_mp: false, contenido, imagen: imgCheck.dataUrl, fecha, padre
    });
  } catch (err) {
    console.error('Error al crear respuesta:', err);
    res.status(500).json({ error: 'No se pudo enviar la respuesta.' });
  }
});

// Borrar respuesta (solo autor o admin)
app.delete('/api/respuestas/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de comentario inválido.' });

    const token = req.headers['x-user-token'];
    const respRes = await pool.query('SELECT autor_token FROM respuestas WHERE no = $1', [no]);
    const resp = respRes.rows[0];
    if (!resp) return res.status(404).json({ error: 'El comentario no existe.' });

    if (resp.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este comentario.' });
    }

    await pool.query('DELETE FROM respuestas WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al borrar respuesta:', err);
    res.status(500).json({ error: 'Error al borrar el comentario.' });
  }
});

// =====================================================
// 8. Sistema de Solicitudes y Mensajes Privados (MP)
// =====================================================

app.get('/api/mp/bandeja', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const [privRes, pendRes, acepRes] = await Promise.all([
      pool.query('SELECT ocultar_mp FROM usuarios_privacidad WHERE user_id = $1', [miId]),
      pool.query(
        `SELECT id, de_nombre, fecha FROM solicitudes
         WHERE para_id = $1 AND estado = 'pendiente' ORDER BY id DESC`,
        [miId]
      ),
      pool.query(
        `SELECT s.id, s.de_id, s.de_nombre, s.para_id,
                (SELECT MAX(m.id) FROM mensajes_privados m
                 WHERE (m.de_id = s.de_id AND m.para_id = s.para_id)
                    OR (m.de_id = s.para_id AND m.para_id = s.de_id)) AS ultimo_msg_id
         FROM solicitudes s
         WHERE (s.de_id = $1 OR s.para_id = $1) AND s.estado = 'aceptada'
         ORDER BY COALESCE(
           (SELECT MAX(m.id) FROM mensajes_privados m
            WHERE (m.de_id = s.de_id AND m.para_id = s.para_id)
               OR (m.de_id = s.para_id AND m.para_id = s.de_id)),
           s.id
         ) DESC`,
        [miId]
      )
    ]);

    const ocultarMp = privRes.rows[0] ? Boolean(privRes.rows[0].ocultar_mp) : false;

    const contactos = acepRes.rows.map((s) => {
      const otroId = s.de_id === miId ? s.para_id : s.de_id;
      const etiqueta = s.de_id === miId ? `conversación #${s.id}` : `${s.de_nombre} · #${s.id}`;
      return {
        otro_id: otroId,
        etiqueta,
        ultimo_msg_id: s.ultimo_msg_id || 0
      };
    });

    res.json({ miId, ocultarMp, pendientes: pendRes.rows, contactos });
  } catch (err) {
    console.error('Error al cargar bandeja MP:', err);
    res.status(500).json({ error: 'Error al cargar mensajes privados.' });
  }
});

app.post('/api/mp/solicitar', limitadorPublicar, async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const tipo = req.body.tipo;
    const no = parseInt(req.body.no, 10);
    const miNombre = (req.body.miNombre || '').trim().slice(0, 30) || 'anónimo';

    if (!no || !['post', 'respuesta', 'tablero'].includes(tipo)) {
      return res.status(400).json({ error: 'Publicación de destino no válida.' });
    }

    const tabla = tipo === 'post' ? 'posts' : tipo === 'respuesta' ? 'respuestas' : 'tableros';
    const itemRes = await pool.query(`SELECT autor_id FROM ${tabla} WHERE no = $1`, [no]);
    if (itemRes.rows.length === 0) {
      return res.status(404).json({ error: 'La publicación ya no existe.' });
    }

    const paraId = itemRes.rows[0].autor_id;
    if (!paraId || paraId === miId) {
      return res.status(400).json({ error: 'No puedes enviarte una solicitud a ti mismo.' });
    }

    const privRes = await pool.query('SELECT ocultar_mp FROM usuarios_privacidad WHERE user_id = $1', [paraId]);
    if (privRes.rows[0] && privRes.rows[0].ocultar_mp) {
      return res.status(403).json({ error: 'Este usuario tiene las solicitudes privadas desactivadas.' });
    }

    const exRes = await pool.query(
      `SELECT * FROM solicitudes
       WHERE (de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1)`,
      [miId, paraId]
    );
    const existente = exRes.rows[0];

    if (existente) {
      if (existente.estado === 'aceptada') {
        return res.status(400).json({ error: 'Ya tienes una conversación activa con este usuario.' });
      }
      if (existente.de_id === paraId && existente.estado === 'pendiente') {
        await pool.query(`UPDATE solicitudes SET estado = 'aceptada' WHERE id = $1`, [existente.id]);
        return res.json({ ok: true, mensaje: '¡Solicitud mutua aceptada! Ya pueden chatear en [ chats ].' });
      }
      return res.status(400).json({ error: 'Ya enviaste una solicitud a este usuario.' });
    }

    const fecha = new Date().toISOString();
    await pool.query(
      `INSERT INTO solicitudes (de_id, de_nombre, para_id, estado, fecha) VALUES ($1, $2, $3, 'pendiente', $4)`,
      [miId, miNombre, paraId, fecha]
    );

    res.status(201).json({ ok: true, mensaje: 'Solicitud enviada. Revisa [ chats ] cuando acepte.' });
  } catch (err) {
    console.error('Error al solicitar MP:', err);
    res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  }
});

app.post('/api/mp/solicitudes/:id/responder', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'Solicitud inválida.' });

    const accion = req.body.accion;
    const solRes = await pool.query('SELECT id FROM solicitudes WHERE id = $1 AND para_id = $2', [id, miId]);
    if (solRes.rows.length === 0) return res.status(404).json({ error: 'Solicitud no encontrada.' });

    if (accion === 'aceptar') {
      await pool.query(`UPDATE solicitudes SET estado = 'aceptada' WHERE id = $1`, [id]);
    } else {
      await pool.query('DELETE FROM solicitudes WHERE id = $1', [id]);
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Error al responder solicitud:', err);
    res.status(500).json({ error: 'Error al responder la solicitud.' });
  }
});

app.delete('/api/mp/contacto/:otroId', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
    if (!/^[a-f0-9]{5}$/.test(otroId)) {
      return res.status(400).json({ error: 'Contacto no válido.' });
    }

    await pool.query(
      `DELETE FROM solicitudes
       WHERE (de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1)`,
      [miId, otroId]
    );
    await pool.query(
      `DELETE FROM mensajes_privados
       WHERE (de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1)`,
      [miId, otroId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al eliminar contacto:', err);
    res.status(500).json({ error: 'No se pudo eliminar el contacto.' });
  }
});

app.get('/api/mp/chat/:otroId', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
    if (!/^[a-f0-9]{5}$/.test(otroId)) {
      return res.status(400).json({ error: 'Conversación no válida.' });
    }

    const afterId = parseInt(req.query.after, 10) || 0;

    const conRes = await pool.query(
      `SELECT id FROM solicitudes
       WHERE ((de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1)) AND estado = 'aceptada'`,
      [miId, otroId]
    );
    if (conRes.rows.length === 0) return res.status(403).json({ error: 'Este chat ya no está activo.' });

    let msgRes;
    if (afterId > 0) {
      msgRes = await pool.query(
        `SELECT id, de_id, contenido, imagen, fecha FROM mensajes_privados
         WHERE ((de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1))
           AND id > $3
         ORDER BY id ASC LIMIT 80`,
        [miId, otroId, afterId]
      );
    } else {
      msgRes = await pool.query(
        `SELECT * FROM (
           SELECT id, de_id, contenido, imagen, fecha FROM mensajes_privados
           WHERE (de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1)
           ORDER BY id DESC LIMIT 80
         ) sub ORDER BY id ASC`,
        [miId, otroId]
      );
    }

    const mensajesSeguros = msgRes.rows.map((m) => ({
      id: m.id,
      es_mio: m.de_id === miId,
      contenido: m.contenido,
      imagen: m.imagen,
      fecha: m.fecha
    }));

    res.json({ mensajes: mensajesSeguros });
  } catch (err) {
    console.error('Error al cargar chat MP:', err);
    res.status(500).json({ error: 'Error al cargar el chat.' });
  }
});

app.post('/api/mp/chat/:otroId', limitadorMP, upload.single('imagen'), async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
    if (!/^[a-f0-9]{5}$/.test(otroId)) {
      return res.status(400).json({ error: 'Destinatario no válido.' });
    }

    const contenido = (req.body.contenido || '').trim().slice(0, 500);
    const imgCheck = archivoADataUrlSegura(req.file);
    if (imgCheck.error) return res.status(400).json({ error: imgCheck.error });

    if (!contenido && !imgCheck.dataUrl) {
      return res.status(400).json({ error: 'Escribe un mensaje o adjunta una imagen.' });
    }

    const conRes = await pool.query(
      `SELECT id FROM solicitudes
       WHERE ((de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1)) AND estado = 'aceptada'`,
      [miId, otroId]
    );
    if (conRes.rows.length === 0) return res.status(403).json({ error: 'Primero deben aceptar la solicitud.' });

    const fecha = new Date().toISOString();
    const insRes = await pool.query(
      'INSERT INTO mensajes_privados (de_id, para_id, contenido, imagen, fecha) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [miId, otroId, contenido, imgCheck.dataUrl, fecha]
    );

    res.status(201).json({
      id: insRes.rows[0].id,
      es_mio: true,
      contenido,
      imagen: imgCheck.dataUrl,
      fecha
    });
  } catch (err) {
    console.error('Error al enviar mensaje MP:', err);
    res.status(500).json({ error: 'No se pudo enviar el mensaje privado.' });
  }
});

// Manejador centralizado de errores (Multer y otros)
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'La imagen supera el límite máximo de 2 MB.' });
  }
  if (err) {
    return res.status(400).json({ error: err.message || 'Error en la solicitud.' });
  }
});

inicializarBD()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Servidor de Daithona v2.0 corriendo en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Error crítico al iniciar la base de datos:', err);
    process.exit(1);
  });
