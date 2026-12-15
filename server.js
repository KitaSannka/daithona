/* =====================================================
   DAITHONA - server.js
   Backend completo en Node.js + Express + SQLite
   Guarda datos en daithona.db y las imágenes en /uploads
   ===================================================== */

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// 1. Asegurar que exista la carpeta de imágenes subidas
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// 2. Configurar almacenamiento de imágenes con Multer (máx. 2 MB)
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
  limits: { fileSize: 2 * 1024 * 1024 }, // Límite 2 MB por imagen
  fileFilter: (_req, file, cb) => {
    const permitidos = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (permitidos.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Formato de imagen no permitido (usa jpg, png, webp o gif).'));
  }
});

// 3. Inicializar Base de Datos SQLite
const dbPath = path.join(__dirname, 'daithona.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error('Error al abrir SQLite:', err.message);
  else console.log('Base de datos SQLite conectada en:', dbPath);
});

db.serialize(() => {
  db.run('PRAGMA foreign_keys = ON');

  // Secuencia global "no" para mantener el estilo numerado único (No.1, No.2, No.3...)
  db.run(`
    CREATE TABLE IF NOT EXISTS secuencia (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ultimo_no INTEGER NOT NULL
    )
  `);
  db.run(`INSERT OR IGNORE INTO secuencia (id, ultimo_no) VALUES (1, 0)`);

  // Tabla de tableros
  db.run(`
    CREATE TABLE IF NOT EXISTS tableros (
      no INTEGER PRIMARY KEY,
      titulo TEXT NOT NULL UNIQUE COLLATE NOCASE,
      descripcion TEXT NOT NULL,
      nombre TEXT NOT NULL,
      thumb TEXT,
      fecha TEXT NOT NULL
    )
  `);

  // Tabla de posts / hilos
  db.run(`
    CREATE TABLE IF NOT EXISTS posts (
      no INTEGER PRIMARY KEY,
      tablero INTEGER REFERENCES tableros(no) ON DELETE CASCADE,
      titulo TEXT NOT NULL,
      contenido TEXT NOT NULL,
      nombre TEXT NOT NULL,
      thumb TEXT,
      fecha TEXT NOT NULL,
      bump TEXT NOT NULL
    )
  `);

  // Tabla de respuestas dentro de los hilos
  db.run(`
    CREATE TABLE IF NOT EXISTS respuestas (
      no INTEGER PRIMARY KEY,
      post_no INTEGER NOT NULL REFERENCES posts(no) ON DELETE CASCADE,
      nombre TEXT NOT NULL,
      contenido TEXT NOT NULL,
      imagen TEXT,
      fecha TEXT NOT NULL,
      padre INTEGER REFERENCES respuestas(no) ON DELETE SET NULL
    )
  `);
});

// Helpers con Promesas para SQLite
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

// Genera el siguiente número correlativo global (No.X)
async function obtenerSiguienteNo() {
  await dbRun('UPDATE secuencia SET ultimo_no = ultimo_no + 1 WHERE id = 1');
  const fila = await dbGet('SELECT ultimo_no FROM secuencia WHERE id = 1');
  return fila.ultimo_no;
}

// 4. Middlewares para servir el frontend y las imágenes
app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR));
app.use(express.static(path.join(__dirname, 'public')));

// 5. Rutas de la API

// GET /api/datos -> Devuelve todos los tableros, posts y respuestas
app.get('/api/datos', async (_req, res) => {
  try {
    const tableros = await dbAll('SELECT * FROM tableros ORDER BY no DESC');
    const posts = await dbAll('SELECT * FROM posts ORDER BY bump DESC');
    const respuestas = await dbAll('SELECT * FROM respuestas ORDER BY no ASC');

    const mapaRespuestas = {};
    respuestas.forEach((r) => {
      if (!mapaRespuestas[r.post_no]) mapaRespuestas[r.post_no] = [];
      mapaRespuestas[r.post_no].push({
        no: r.no,
        nombre: r.nombre,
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

// POST /api/tableros -> Crear un nuevo tablero
app.post('/api/tableros', upload.single('thumbnail'), async (req, res) => {
  try {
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
      'INSERT INTO tableros (no, titulo, descripcion, nombre, thumb, fecha) VALUES (?, ?, ?, ?, ?, ?)',
      [no, titulo, descripcion, nombre, thumb, fecha]
    );

    res.status(201).json({ no, titulo, descripcion, nombre, thumb, fecha });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo crear el tablero.' });
  }
});

// POST /api/posts -> Crear un nuevo hilo
app.post('/api/posts', upload.single('thumbnail'), async (req, res) => {
  try {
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
      'INSERT INTO posts (no, tablero, titulo, contenido, nombre, thumb, fecha, bump) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [no, tablero, titulo, contenido, nombre, thumb, fecha, fecha]
    );

    res.status(201).json({
      no, tablero, titulo, contenido, nombre, thumb, fecha, bump: fecha, respuestas: []
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo publicar el post.' });
  }
});

// POST /api/posts/:no/respuestas -> Responder a un hilo
app.post('/api/posts/:no/respuestas', upload.single('imagen'), async (req, res) => {
  try {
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
      'INSERT INTO respuestas (no, post_no, nombre, contenido, imagen, fecha, padre) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [no, postNo, nombre, contenido, imagen, fecha, padre]
    );

    await dbRun('UPDATE posts SET bump = ? WHERE no = ?', [fecha, postNo]);

    res.status(201).json({ no, nombre, contenido, imagen, fecha, padre });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo enviar la respuesta.' });
  }
});

// Manejo de errores de Multer
app.use((err, _req, res, _next) => {
  if (err) return res.status(400).json({ error: err.message });
});

app.listen(PORT, () => {
  console.log(`Servidor de Daithona corriendo en http://localhost:${PORT}`);
});
