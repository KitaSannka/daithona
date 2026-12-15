/* =====================================================
   DAITHONA - server.js (Completo)
   Backend permanente con PostgreSQL (Neon), Privacidad,
   Modo Admin, Borrado e Imágenes en Mensajes Privados
   ===================================================== */

const express = require('express');
const { Pool } = require('pg');
const multer = require('multer');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'Idksoyunamulti';

// 1. Conexión a PostgreSQL (Neon)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

// 2. Configuración de Multer en memoria (máx. 2 MB)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const permitidos = ['image/jpeg', 'image/png', 'image/x-png', 'image/apng', 'image/webp', 'image/gif'];
    if (permitidos.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Formato de imagen no permitido (usa jpg, png, webp o gif).'));
  }
});

function archivoADataUrl(file) {
  if (!file) return null;
  return `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
}

// 3. Crear y migrar tablas automáticamente en Neon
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

  await pool.query(`ALTER TABLE mensajes_privados ADD COLUMN IF NOT EXISTS imagen TEXT`);

  console.log('Tablas de PostgreSQL (Neon) listas.');
}

async function obtenerSiguienteNo() {
  const res = await pool.query('UPDATE secuencia SET ultimo_no = ultimo_no + 1 WHERE id = 1 RETURNING ultimo_no');
  return res.rows[0].ultimo_no;
}

function tokenAIdPublico(token) {
  if (!token || typeof token !== 'string' || token.length < 8) return null;
  return crypto.createHash('sha256').update('daithona_salt_' + token).digest('hex').slice(0, 5);
}

function esAdminValido(req) {
  const clave = req.headers['x-admin-key'] || (req.body && req.body.adminKey) || '';
  return clave === ADMIN_KEY;
}

// 4. Middlewares
app.use(express.json());
app.use(express.static(__dirname));

// 5. Rutas de Administrador y Privacidad de Usuario
app.post('/api/admin/verificar', (req, res) => {
  if (esAdminValido(req)) return res.json({ ok: true });
  return res.status(401).json({ error: 'Clave de administrador incorrecta.' });
});

app.post('/api/usuario/privacidad', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const ocultar = Boolean(req.body.ocultar);
    await pool.query(
      `INSERT INTO usuarios_privacidad (user_id, ocultar_mp)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET ocultar_mp = $2`,
      [miId, ocultar]
    );
    res.json({ ok: true, ocultar_mp: ocultar });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo actualizar la privacidad.' });
  }
});

// 6. Obtener datos públicos (SIN exponer IDs de autores)
app.get('/api/datos', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);

    const privRes = await pool.query('SELECT user_id, ocultar_mp FROM usuarios_privacidad');
    const ocultarMap = {};
    privRes.rows.forEach((u) => {
      if (u.ocultar_mp) ocultarMap[u.user_id] = true;
    });

    const tabRes = await pool.query(
      'SELECT no, titulo, descripcion, nombre, autor_id, thumb, fecha FROM tableros ORDER BY no DESC'
    );
    const postRes = await pool.query(
      'SELECT no, tablero, titulo, contenido, nombre, autor_id, thumb, fecha, bump FROM posts ORDER BY bump DESC'
    );
    const respRes = await pool.query(
      'SELECT no, post_no, nombre, autor_id, contenido, imagen, fecha, padre FROM respuestas ORDER BY no ASC'
    );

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
    console.error(err);
    res.status(500).json({ error: 'Error al cargar los datos del foro.' });
  }
});

// Crear tablero
app.post('/api/tableros', upload.single('thumbnail'), async (req, res) => {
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

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();
    const thumb = archivoADataUrl(req.file);

    await pool.query(
      'INSERT INTO tableros (no, titulo, descripcion, nombre, autor_id, autor_token, thumb, fecha) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [no, titulo, descripcion, nombre, autorId, token, thumb, fecha]
    );

    res.status(201).json({
      no, titulo, descripcion, nombre, es_mio: true, permite_mp: false, thumb, fecha
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo crear el tablero.' });
  }
});

// Borrar tablero
app.delete('/api/tableros/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    const token = req.headers['x-user-token'];
    const tabRes = await pool.query('SELECT * FROM tableros WHERE no = $1', [no]);
    const tablero = tabRes.rows[0];
    if (!tablero) return res.status(404).json({ error: 'El tablero no existe.' });

    if (tablero.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este tablero.' });
    }

    await pool.query('DELETE FROM tableros WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al borrar el tablero.' });
  }
});

// Crear post
app.post('/api/posts', upload.single('thumbnail'), async (req, res) => {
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

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();
    const thumb = archivoADataUrl(req.file);

    await pool.query(
      'INSERT INTO posts (no, tablero, titulo, contenido, nombre, autor_id, autor_token, thumb, fecha, bump) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [no, tablero, titulo, contenido, nombre, autorId, token, thumb, fecha, fecha]
    );

    res.status(201).json({
      no, tablero, titulo, contenido, nombre, es_mio: true, permite_mp: false, thumb, fecha, bump: fecha, respuestas: []
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo publicar el post.' });
  }
});

// Borrar post
app.delete('/api/posts/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    const token = req.headers['x-user-token'];
    const postRes = await pool.query('SELECT * FROM posts WHERE no = $1', [no]);
    const post = postRes.rows[0];
    if (!post) return res.status(404).json({ error: 'El post no existe.' });

    if (post.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este post.' });
    }

    await pool.query('DELETE FROM posts WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al borrar el post.' });
  }
});

// Responder a un hilo
app.post('/api/posts/:no/respuestas', upload.single('imagen'), async (req, res) => {
  try {
    const token = req.headers['x-user-token'];
    const autorId = tokenAIdPublico(token);
    if (!autorId) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const postNo = parseInt(req.params.no, 10);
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

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();
    const imagen = archivoADataUrl(req.file);

    await pool.query(
      'INSERT INTO respuestas (no, post_no, nombre, autor_id, autor_token, contenido, imagen, fecha, padre) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [no, postNo, nombre, autorId, token, contenido, imagen, fecha, padre]
    );

    await pool.query('UPDATE posts SET bump = $1 WHERE no = $2', [fecha, postNo]);

    res.status(201).json({
      no, nombre, es_mio: true, permite_mp: false, contenido, imagen, fecha, padre
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo enviar la respuesta.' });
  }
});

// Borrar respuesta
app.delete('/api/respuestas/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    const token = req.headers['x-user-token'];
    const respRes = await pool.query('SELECT * FROM respuestas WHERE no = $1', [no]);
    const resp = respRes.rows[0];
    if (!resp) return res.status(404).json({ error: 'El comentario no existe.' });

    if (resp.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este comentario.' });
    }

    await pool.query('DELETE FROM respuestas WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al borrar el comentario.' });
  }
});

// =====================================================
// 7. Sistema de Solicitudes y Mensajes Privados (MP)
// =====================================================

app.get('/api/mp/bandeja', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const privRes = await pool.query('SELECT ocultar_mp FROM usuarios_privacidad WHERE user_id = $1', [miId]);
    const ocultarMp = privRes.rows[0] ? Boolean(privRes.rows[0].ocultar_mp) : false;

    const pendRes = await pool.query(
      `SELECT id, de_nombre, fecha FROM solicitudes
       WHERE para_id = $1 AND estado = 'pendiente' ORDER BY id DESC`,
      [miId]
    );

    const acepRes = await pool.query(
      `SELECT id, de_id, de_nombre, para_id FROM solicitudes
       WHERE (de_id = $1 OR para_id = $1) AND estado = 'aceptada' ORDER BY id DESC`,
      [miId]
    );

    const contactos = acepRes.rows.map((s) => {
      const otroId = s.de_id === miId ? s.para_id : s.de_id;
      const nombreVisible = s.de_id === miId ? `chat #${s.id}` : `${s.de_nombre} (chat #${s.id})`;
      return {
        otro_id: otroId,
        etiqueta: nombreVisible
      };
    });

    res.json({ miId, ocultarMp, pendientes: pendRes.rows, contactos });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar mensajes privados.' });
  }
});

app.post('/api/mp/solicitar', async (req, res) => {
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
        return res.status(400).json({ error: 'Ya tienes un chat activo con este usuario.' });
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
    console.error(err);
    res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  }
});

app.post('/api/mp/solicitudes/:id/responder', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const id = parseInt(req.params.id, 10);
    const accion = req.body.accion;
    const solRes = await pool.query('SELECT * FROM solicitudes WHERE id = $1 AND para_id = $2', [id, miId]);
    if (solRes.rows.length === 0) return res.status(404).json({ error: 'Solicitud no encontrada.' });

    if (accion === 'aceptar') {
      await pool.query(`UPDATE solicitudes SET estado = 'aceptada' WHERE id = $1`, [id]);
    } else {
      await pool.query('DELETE FROM solicitudes WHERE id = $1', [id]);
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al responder solicitud.' });
  }
});

app.delete('/api/mp/contacto/:otroId', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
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
    console.error(err);
    res.status(500).json({ error: 'No se pudo eliminar el contacto.' });
  }
});

app.get('/api/mp/chat/:otroId', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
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
    console.error(err);
    res.status(500).json({ error: 'Error al cargar el chat.' });
  }
});

app.post('/api/mp/chat/:otroId', upload.single('imagen'), async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
    const contenido = (req.body.contenido || '').trim().slice(0, 500);
    const imagen = archivoADataUrl(req.file);

    if (!contenido && !imagen) {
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
      [miId, otroId, contenido, imagen, fecha]
    );

    res.status(201).json({
      id: insRes.rows[0].id,
      es_mio: true,
      contenido,
      imagen,
      fecha
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo enviar el mensaje privado.' });
  }
});

app.use((err, _req, res, _next) => {
  if (err) return res.status(400).json({ error: err.message });
});

inicializarBD()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Servidor de Daithona corriendo en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Error crítico al iniciar la base de datos:', err);
    process.exit(1);
  });
