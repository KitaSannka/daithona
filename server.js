/* =====================================================
   DAITHONA - server.js
   Backend completo con Tokens de Usuario, Modo Admin,
   Borrado de posts/respuestas y Mensajes Privados (MP)
   ===================================================== */

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// CLAVE DE ADMINISTRADOR (puedes cambiarla en Render -> Environment -> ADMIN_KEY, o aquí mismo)
const ADMIN_KEY = process.env.ADMIN_KEY || 'daithona2026';

// 1. Carpeta de imágenes subidas
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// 2. Configuración de Multer (máx. 2 MB)
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    const nombreUnico = Date.now() + '-' + crypto.randomBytes(6).toString('hex') + ext;
    cb(null, nombreUnico);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const permitidos = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (permitidos.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Formato de imagen no permitido (usa jpg, png, webp o gif).'));
  }
});

// 3. Base de datos SQLite
const dbPath = path.join(__dirname, 'daithona.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error('Error al abrir SQLite:', err.message);
  else console.log('Base de datos SQLite conectada en:', dbPath);
});

db.serialize(() => {
  db.run('PRAGMA foreign_keys = ON');

  db.run(`
    CREATE TABLE IF NOT EXISTS secuencia (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ultimo_no INTEGER NOT NULL
    )
  `);
  db.run(`INSERT OR IGNORE INTO secuencia (id, ultimo_no) VALUES (1, 0)`);

  db.run(`
    CREATE TABLE IF NOT EXISTS tableros (
      no INTEGER PRIMARY KEY,
      titulo TEXT NOT NULL UNIQUE COLLATE NOCASE,
      descripcion TEXT NOT NULL,
      nombre TEXT NOT NULL,
      autor_id TEXT NOT NULL,
      autor_token TEXT NOT NULL,
      thumb TEXT,
      fecha TEXT NOT NULL
    )
  `);

  db.run(`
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

  db.run(`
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

  // Solicitudes de amistad / chat privado entre IDs públicos
  db.run(`
    CREATE TABLE IF NOT EXISTS solicitudes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      de_id TEXT NOT NULL,
      de_nombre TEXT NOT NULL,
      para_id TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'pendiente',
      fecha TEXT NOT NULL,
      UNIQUE(de_id, para_id)
    )
  `);

  // Mensajes privados entre usuarios aceptados
  db.run(`
    CREATE TABLE IF NOT EXISTS mensajes_privados (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      de_id TEXT NOT NULL,
      para_id TEXT NOT NULL,
      contenido TEXT NOT NULL,
      fecha TEXT NOT NULL
    )
  `);
});

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

async function obtenerSiguienteNo() {
  await dbRun('UPDATE secuencia SET ultimo_no = ultimo_no + 1 WHERE id = 1');
  const fila = await dbGet('SELECT ultimo_no FROM secuencia WHERE id = 1');
  return fila.ultimo_no;
}

// Convierte el token secreto del navegador en un ID público corto de 5 caracteres (ej: "a4f91")
function tokenAIdPublico(token) {
  if (!token || typeof token !== 'string' || token.length < 8) return null;
  return crypto.createHash('sha256').update('daithona_salt_' + token).digest('hex').slice(0, 5);
}

function esAdminValido(req) {
  const clave = req.headers['x-admin-key'] || (req.body && req.body.adminKey) || '';
  return clave === ADMIN_KEY;
}

function borrarArchivoSiExiste(rutaWeb) {
  if (!rutaWeb || !rutaWeb.startsWith('/uploads/')) return;
  const archivo = path.join(UPLOADS_DIR, path.basename(rutaWeb));
  fs.unlink(archivo, () => {});
}

// 4. Middlewares (sirviendo archivos desde la raíz del repositorio)
app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR));
app.use(express.static(__dirname));

// 5. Rutas de la API

// Validar clave de administrador
app.post('/api/admin/verificar', (req, res) => {
  if (esAdminValido(req)) return res.json({ ok: true });
  return res.status(401).json({ error: 'Clave de administrador incorrecta.' });
});

// Obtener todos los datos públicos (sin exponer los tokens secretos)
app.get('/api/datos', async (_req, res) => {
  try {
    const tableros = await dbAll(
      'SELECT no, titulo, descripcion, nombre, autor_id, thumb, fecha FROM tableros ORDER BY no DESC'
    );
    const posts = await dbAll(
      'SELECT no, tablero, titulo, contenido, nombre, autor_id, thumb, fecha, bump FROM posts ORDER BY bump DESC'
    );
    const respuestas = await dbAll(
      'SELECT no, post_no, nombre, autor_id, contenido, imagen, fecha, padre FROM respuestas ORDER BY no ASC'
    );

    const mapaRespuestas = {};
    respuestas.forEach((r) => {
      if (!mapaRespuestas[r.post_no]) mapaRespuestas[r.post_no] = [];
      mapaRespuestas[r.post_no].push({
        no: r.no,
        nombre: r.nombre,
        autor_id: r.autor_id,
        contenido: r.contenido,
        imagen: r.imagen,
        fecha: r.fecha,
        padre: r.padre
      });
    });

    const postsCompletos = posts.map((p) => ({
      ...p,
      respuestas: mapaRespuestas[p.no] || []
    }));

    res.json({ tableros, posts: postsCompletos });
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

    const existente = await dbGet(
      'SELECT no FROM tableros WHERE LOWER(TRIM(titulo)) = LOWER(TRIM(?))',
      [titulo]
    );
    if (existente) {
      return res.status(409).json({ error: 'Ya existe un tablero con ese nombre.' });
    }

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();
    const thumb = req.file ? `/uploads/${req.file.filename}` : null;

    await dbRun(
      'INSERT INTO tableros (no, titulo, descripcion, nombre, autor_id, autor_token, thumb, fecha) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [no, titulo, descripcion, nombre, autorId, token, thumb, fecha]
    );

    res.status(201).json({ no, titulo, descripcion, nombre, autor_id: autorId, thumb, fecha });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo crear el tablero.' });
  }
});

// Borrar tablero (solo creador o admin)
app.delete('/api/tableros/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    const token = req.headers['x-user-token'];
    const tablero = await dbGet('SELECT * FROM tableros WHERE no = ?', [no]);
    if (!tablero) return res.status(404).json({ error: 'El tablero no existe.' });

    if (tablero.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este tablero.' });
    }

    borrarArchivoSiExiste(tablero.thumb);
    await dbRun('DELETE FROM tableros WHERE no = ?', [no]);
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
      const tabExiste = await dbGet('SELECT no FROM tableros WHERE no = ?', [tablero]);
      if (!tabExiste) return res.status(404).json({ error: 'El tablero indicado no existe.' });
    }

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();
    const thumb = req.file ? `/uploads/${req.file.filename}` : null;

    await dbRun(
      'INSERT INTO posts (no, tablero, titulo, contenido, nombre, autor_id, autor_token, thumb, fecha, bump) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [no, tablero, titulo, contenido, nombre, autorId, token, thumb, fecha, fecha]
    );

    res.status(201).json({
      no, tablero, titulo, contenido, nombre, autor_id: autorId, thumb, fecha, bump: fecha, respuestas: []
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo publicar el post.' });
  }
});

// Borrar post (solo autor o admin)
app.delete('/api/posts/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    const token = req.headers['x-user-token'];
    const post = await dbGet('SELECT * FROM posts WHERE no = ?', [no]);
    if (!post) return res.status(404).json({ error: 'El post no existe.' });

    if (post.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este post.' });
    }

    const resps = await dbAll('SELECT imagen FROM respuestas WHERE post_no = ?', [no]);
    resps.forEach((r) => borrarArchivoSiExiste(r.imagen));
    borrarArchivoSiExiste(post.thumb);

    await dbRun('DELETE FROM posts WHERE no = ?', [no]);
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

    const post = await dbGet('SELECT no FROM posts WHERE no = ?', [postNo]);
    if (!post) return res.status(404).json({ error: 'El hilo no existe.' });

    if (padre) {
      const respPadre = await dbGet(
        'SELECT no, padre FROM respuestas WHERE no = ? AND post_no = ?',
        [padre, postNo]
      );
      if (!respPadre || respPadre.padre !== null) padre = null;
    }

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();
    const imagen = req.file ? `/uploads/${req.file.filename}` : null;

    await dbRun(
      'INSERT INTO respuestas (no, post_no, nombre, autor_id, autor_token, contenido, imagen, fecha, padre) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [no, postNo, nombre, autorId, token, contenido, imagen, fecha, padre]
    );

    await dbRun('UPDATE posts SET bump = ? WHERE no = ?', [fecha, postNo]);

    res.status(201).json({ no, nombre, autor_id: autorId, contenido, imagen, fecha, padre });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo enviar la respuesta.' });
  }
});

// Borrar respuesta (solo autor o admin)
app.delete('/api/respuestas/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    const token = req.headers['x-user-token'];
    const resp = await dbGet('SELECT * FROM respuestas WHERE no = ?', [no]);
    if (!resp) return res.status(404).json({ error: 'El comentario no existe.' });

    if (resp.autor_token !== token && !esAdminValido(req)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este comentario.' });
    }

    borrarArchivoSiExiste(resp.imagen);
    await dbRun('DELETE FROM respuestas WHERE no = ?', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al borrar el comentario.' });
  }
});

// =====================================================
// 6. Sistema de Solicitudes y Mensajes Privados (MP)
// =====================================================

// Obtener bandeja de solicitudes y contactos del usuario
app.get('/api/mp/bandeja', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const pendientes = await dbAll(
      `SELECT id, de_id, de_nombre, fecha FROM solicitudes
       WHERE para_id = ? AND estado = 'pendiente' ORDER BY id DESC`,
      [miId]
    );

    const aceptadas = await dbAll(
      `SELECT id, de_id, de_nombre, para_id FROM solicitudes
       WHERE (de_id = ? OR para_id = ?) AND estado = 'aceptada' ORDER BY id DESC`,
      [miId, miId]
    );

    const contactos = aceptadas.map((s) => ({
      otro_id: s.de_id === miId ? s.para_id : s.de_id,
      etiqueta: s.de_id === miId ? '#' + s.para_id : `${s.de_nombre} (#${s.de_id})`
    }));

    res.json({ miId, pendientes, contactos });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar mensajes privados.' });
  }
});

// Enviar solicitud de chat privado a otro usuario
app.post('/api/mp/solicitar', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const paraId = (req.body.paraId || '').trim().toLowerCase().replace('#', '');
    const miNombre = (req.body.miNombre || '').trim().slice(0, 30) || 'anónimo';

    if (!paraId || paraId === miId) {
      return res.status(400).json({ error: 'ID de destino no válido.' });
    }

    const existente = await dbGet(
      `SELECT * FROM solicitudes
       WHERE (de_id = ? AND para_id = ?) OR (de_id = ? AND para_id = ?)`,
      [miId, paraId, paraId, miId]
    );

    if (existente) {
      if (existente.estado === 'aceptada') {
        return res.status(400).json({ error: 'Ya estás conectado con este usuario.' });
      }
      if (existente.de_id === paraId && existente.estado === 'pendiente') {
        await dbRun(`UPDATE solicitudes SET estado = 'aceptada' WHERE id = ?`, [existente.id]);
        return res.json({ ok: true, mensaje: '¡Solicitud mutua aceptada!' });
      }
      return res.status(400).json({ error: 'Ya enviaste una solicitud a este usuario.' });
    }

    const fecha = new Date().toISOString();
    await dbRun(
      `INSERT INTO solicitudes (de_id, de_nombre, para_id, estado, fecha) VALUES (?, ?, ?, 'pendiente', ?)`,
      [miId, miNombre, paraId, fecha]
    );

    res.status(201).json({ ok: true, mensaje: 'Solicitud enviada a #' + paraId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  }
});

// Aceptar o rechazar una solicitud
app.post('/api/mp/solicitudes/:id/responder', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const id = parseInt(req.params.id, 10);
    const accion = req.body.accion; // 'aceptar' o 'rechazar'
    const sol = await dbGet('SELECT * FROM solicitudes WHERE id = ? AND para_id = ?', [id, miId]);
    if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada.' });

    if (accion === 'aceptar') {
      await dbRun(`UPDATE solicitudes SET estado = 'aceptada' WHERE id = ?`, [id]);
    } else {
      await dbRun('DELETE FROM solicitudes WHERE id = ?', [id]);
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al responder solicitud.' });
  }
});

// Leer historial de chat privado con un contacto aceptado
app.get('/api/mp/chat/:otroId', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
    const conexion = await dbGet(
      `SELECT id FROM solicitudes
       WHERE ((de_id = ? AND para_id = ?) OR (de_id = ? AND para_id = ?)) AND estado = 'aceptada'`,
      [miId, otroId, otroId, miId]
    );
    if (!conexion) return res.status(403).json({ error: 'No tienes permiso para chatear con este usuario.' });

    const mensajes = await dbAll(
      `SELECT id, de_id, para_id, contenido, fecha FROM mensajes_privados
       WHERE (de_id = ? AND para_id = ?) OR (de_id = ? AND para_id = ?)
       ORDER BY id ASC LIMIT 100`,
      [miId, otroId, otroId, miId]
    );

    res.json({ mensajes });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar el chat.' });
  }
});

// Enviar un mensaje privado
app.post('/api/mp/chat/:otroId', async (req, res) => {
  try {
    const miId = tokenAIdPublico(req.headers['x-user-token']);
    if (!miId) return res.status(401).json({ error: 'Token inválido.' });

    const otroId = (req.params.otroId || '').trim().toLowerCase().replace('#', '');
    const contenido = (req.body.contenido || '').trim().slice(0, 1500);
    if (!contenido) return res.status(400).json({ error: 'El mensaje está vacío.' });

    const conexion = await dbGet(
      `SELECT id FROM solicitudes
       WHERE ((de_id = ? AND para_id = ?) OR (de_id = ? AND para_id = ?)) AND estado = 'aceptada'`,
      [miId, otroId, otroId, miId]
    );
    if (!conexion) return res.status(403).json({ error: 'Primero deben aceptar la solicitud.' });

    const fecha = new Date().toISOString();
    const result = await dbRun(
      'INSERT INTO mensajes_privados (de_id, para_id, contenido, fecha) VALUES (?, ?, ?, ?)',
      [miId, otroId, contenido, fecha]
    );

    res.status(201).json({ id: result.lastID, de_id: miId, para_id: otroId, contenido, fecha });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo enviar el mensaje privado.' });
  }
});

app.use((err, _req, res, _next) => {
  if (err) return res.status(400).json({ error: err.message });
});

app.listen(PORT, () => {
  console.log(`Servidor de Daithona corriendo en http://localhost:${PORT}`);
});
