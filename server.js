/* =====================================================
   DAITHONA - server.js (v2.4 Completo)
   Backend permanente con PostgreSQL (Neon), cuentas
   permanentes verificadas por correo (Brevo o Resend),
   rol admin seguro vinculado a cuenta, perfiles públicos,
   privacidad, moderación y mensajes privados (MP).
   ===================================================== */

const express = require('express');
const { Pool } = require('pg');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// Cuenta administradora configurada por correo verificado (o usuario) en variables de entorno
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();

// Proveedores de correo (Brevo permite enviar a todos usando tu Gmail; Resend requiere dominio propio)
const BREVO_API_KEY = (process.env.BREVO_API_KEY || '').trim();
const BREVO_FROM_EMAIL = (process.env.BREVO_FROM_EMAIL || ADMIN_EMAIL || '').trim();
const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim();
const RESEND_FROM = (process.env.RESEND_FROM || 'Daithona <onboarding@resend.dev>').trim();

// 1. Conexión a PostgreSQL (Neon)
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

// 2. Limitador de tasa (Rate Limiter) en memoria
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

setInterval(() => {
  const ahora = Date.now();
  for (const [clave, valor] of cubetasRateLimit.entries()) {
    if (ahora > valor.expira) cubetasRateLimit.delete(clave);
  }
}, 5 * 60 * 1000).unref();

const limitadorPublicar = crearRateLimiter(60 * 1000, 12, 'Estás publicando demasiado rápido. Espera unos segundos.');
const limitadorMP = crearRateLimiter(30 * 1000, 25, 'Demasiados mensajes seguidos. Espera un momento.');
const limitadorAuth = crearRateLimiter(60 * 1000, 8, 'Demasiados intentos. Espera 1 minuto.');

// 3. Validación real de imágenes mediante Magic Bytes
function detectarTipoImagenReal(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return 'image/png';
  const header6 = buffer.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') return 'image/gif';
  const riff = buffer.subarray(0, 4).toString('ascii');
  const webp = buffer.subarray(8, 12).toString('ascii');
  if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
  return null;
}

function archivoADataUrlSegura(file) {
  if (!file || !file.buffer) return { error: null, dataUrl: null };
  const mimeReal = detectarTipoImagenReal(file.buffer);
  if (!mimeReal) {
    return {
      error: 'El archivo no es una imagen válida (solo JPG, PNG, WEBP o GIF reales).',
      dataUrl: null
    };
  }
  return {
    error: null,
    dataUrl: `data:${mimeReal};base64,${file.buffer.toString('base64')}`
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }
});

// 4. Migraciones no destructivas de PostgreSQL
async function inicializarBD() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS secuencia (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ultimo_no INTEGER NOT NULL
    )
  `);
  await pool.query(`INSERT INTO secuencia (id, ultimo_no) VALUES (1, 0) ON CONFLICT (id) DO NOTHING`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios_registrados (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      username_lower TEXT NOT NULL UNIQUE,
      email TEXT,
      es_admin BOOLEAN NOT NULL DEFAULT FALSE,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      user_id TEXT NOT NULL UNIQUE,
      avatar TEXT,
      banner TEXT,
      bio TEXT NOT NULL DEFAULT '',
      creado_en TEXT NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS codigos_verificacion (
      email_lower TEXT PRIMARY KEY,
      email_original TEXT NOT NULL,
      codigo_hash TEXT NOT NULL,
      expira_en BIGINT NOT NULL,
      intentos INTEGER NOT NULL DEFAULT 0,
      enviado_en BIGINT NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sesiones_cuenta (
      token TEXT PRIMARY KEY,
      usuario_id INTEGER NOT NULL REFERENCES usuarios_registrados(id) ON DELETE CASCADE,
      creado_en TEXT NOT NULL
    )
  `);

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
  await pool.query(`ALTER TABLE usuarios_registrados ADD COLUMN IF NOT EXISTS email TEXT`);
  await pool.query(`ALTER TABLE usuarios_registrados ADD COLUMN IF NOT EXISTS es_admin BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE tableros ADD COLUMN IF NOT EXISTS autor_username TEXT`);
  await pool.query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS autor_username TEXT`);
  await pool.query(`ALTER TABLE respuestas ADD COLUMN IF NOT EXISTS autor_username TEXT`);

  if (ADMIN_EMAIL) {
    await pool.query(
      `UPDATE usuarios_registrados SET es_admin = TRUE WHERE LOWER(email) = $1 AND es_admin = FALSE`,
      [ADMIN_EMAIL]
    );
  }
  if (ADMIN_USERNAME) {
    await pool.query(
      `UPDATE usuarios_registrados SET es_admin = TRUE WHERE username_lower = $1 AND es_admin = FALSE`,
      [ADMIN_USERNAME]
    );
  }

  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_usuarios_email_lower ON usuarios_registrados (LOWER(email)) WHERE email IS NOT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_posts_bump ON posts (bump DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_posts_tablero ON posts (tablero)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_posts_username ON posts (LOWER(autor_username))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_respuestas_post_no ON respuestas (post_no, no ASC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mp_participantes ON mensajes_privados (de_id, para_id, id DESC)`);

  console.log('Base de datos PostgreSQL (Neon) verificada sin pérdida de datos.');
}

async function obtenerSiguienteNo() {
  const res = await pool.query('UPDATE secuencia SET ultimo_no = ultimo_no + 1 WHERE id = 1 RETURNING ultimo_no');
  return res.rows[0].ultimo_no;
}

function hashearPassword(password, saltExistente) {
  const salt = saltExistente || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verificarPassword(password, salt, hashGuardado) {
  const { hash } = hashearPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(hashGuardado, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function esEmailValido(email) {
  return typeof email === 'string' && email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function hashearCodigo(emailLower, codigo) {
  return crypto.createHash('sha256').update(`daithona_code_${emailLower}_${codigo}`).digest('hex');
}

function esUsuarioAdmin(u) {
  if (!u) return false;
  if (Boolean(u.es_admin)) return true;
  if (ADMIN_EMAIL && u.email && u.email.trim().toLowerCase() === ADMIN_EMAIL) return true;
  if (ADMIN_USERNAME && u.username_lower && u.username_lower === ADMIN_USERNAME) return true;
  return false;
}

async function enviarCorreoVerificacion(emailDestino, codigo) {
  const asunto = `Código de verificación de Daithona: ${codigo}`;
  const texto = `Hola,\n\nTu código de verificación para crear tu cuenta en Daithona es: ${codigo}\n\nEste código vence en 15 minutos.`;

  // 1. Si Brevo está configurado (permite enviar a TODOS usando tu Gmail sin dominio propio)
  if (BREVO_API_KEY) {
    if (!esEmailValido(BREVO_FROM_EMAIL)) {
      return {
        ok: false,
        sinConfigurar: false,
        mensajeError: 'Falta configurar BREVO_FROM_EMAIL en Render con tu correo verificado en Brevo.'
      };
    }

    const respBrevo = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': BREVO_API_KEY,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: 'Daithona', email: BREVO_FROM_EMAIL },
        to: [{ email: emailDestino }],
        subject: asunto,
        textContent: texto
      })
    });

    if (!respBrevo.ok) {
      const detalle = await respBrevo.text().catch(() => '');
      console.error('Error al enviar correo con Brevo:', respBrevo.status, detalle);
      if (respBrevo.status === 401) {
        return {
          ok: false,
          sinConfigurar: false,
          mensajeError: 'La clave BREVO_API_KEY en Render es inválida.'
        };
      }
      return {
        ok: false,
        sinConfigurar: false,
        mensajeError: 'Brevo no pudo enviar el correo. Verifica que BREVO_FROM_EMAIL esté confirmado en Senders.'
      };
    }

    return { ok: true };
  }

  // 2. Si Resend está configurado
  if (RESEND_API_KEY) {
    const respuesta = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [emailDestino],
        subject: asunto,
        text: texto
      })
    });

    if (!respuesta.ok) {
      const detalle = await respuesta.text().catch(() => '');
      console.error('Error al enviar correo con Resend:', respuesta.status, detalle);

      if (respuesta.status === 401) {
        return {
          ok: false,
          sinConfigurar: false,
          mensajeError: 'La clave RESEND_API_KEY en Render es inválida o fue revocada.'
        };
      }

      if (respuesta.status === 403 && (detalle.includes('testing emails') || detalle.includes('verify a domain'))) {
        return {
          ok: false,
          sinConfigurar: false,
          mensajeError: 'Modo prueba de Resend: con onboarding@resend.dev solo puedes enviar códigos al mismo correo de tu cuenta Resend. Para enviar a todos, configura Brevo (gratis con Gmail) o verifica un dominio propio en Resend.'
        };
      }

      return {
        ok: false,
        sinConfigurar: false,
        mensajeError: 'Resend no pudo enviar el correo. Revisa los logs en Render o verifica tu dominio.'
      };
    }

    return { ok: true };
  }

  console.log(`[DAITHONA VERIFICACIÓN] Código para ${emailDestino}: ${codigo}`);
  return { ok: false, sinConfigurar: true };
}

function tokenAIdPublico(token) {
  if (!token || typeof token !== 'string') return null;
  const limpio = token.trim();
  if (limpio.length < 16 || limpio.length > 128) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(limpio)) return null;
  return crypto.createHash('sha256').update('daithona_salt_' + limpio).digest('hex').slice(0, 5);
}

async function resolverActor(req) {
  const sessionToken = String(req.headers['x-session-token'] || '').trim();
  if (sessionToken) {
    const res = await pool.query(
      `SELECT u.id, u.username, u.username_lower, u.email, u.es_admin, u.user_id, u.avatar, u.banner, u.bio, u.creado_en
       FROM sesiones_cuenta s
       JOIN usuarios_registrados u ON u.id = s.usuario_id
       WHERE s.token = $1`,
      [sessionToken]
    );
    if (res.rows[0]) {
      const u = res.rows[0];
      return {
        esCuenta: true,
        esAdmin: esUsuarioAdmin(u),
        cuentaId: u.id,
        username: u.username,
        userId: u.user_id,
        avatar: u.avatar,
        banner: u.banner,
        bio: u.bio,
        creadoEn: u.creado_en,
        authToken: 'acc_' + u.id
      };
    }
  }

  const guestToken = String(req.headers['x-user-token'] || '').trim();
  const guestId = tokenAIdPublico(guestToken);
  if (!guestId) return null;

  return {
    esCuenta: false,
    esAdmin: false,
    cuentaId: null,
    username: null,
    userId: guestId,
    avatar: null,
    banner: null,
    bio: '',
    creadoEn: null,
    authToken: guestToken
  };
}

// 5. Middlewares de seguridad, JSON y archivos estáticos
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

// 6. Rutas de Administrador (vinculadas exclusivamente a cuenta verificada), Cuentas, Perfiles y Privacidad
app.get('/api/admin/base-datos', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor || !actor.esCuenta || !actor.esAdmin) {
      return res.status(403).json({ error: 'Acceso denegado. Esta cuenta no tiene permisos de administrador.' });
    }

    const [usuariosRes, tablerosRes, postsRes, statsRes] = await Promise.all([
      pool.query(`
        SELECT
          u.id,
          u.username,
          u.email,
          u.es_admin,
          u.user_id,
          u.avatar,
          u.banner,
          u.bio,
          u.creado_en,
          COALESCE(p.ocultar_mp, FALSE) AS ocultar_mp,
          (SELECT COUNT(*)::int FROM posts po WHERE LOWER(po.autor_username) = u.username_lower) AS total_posts,
          (SELECT COUNT(*)::int FROM tableros ta WHERE LOWER(ta.autor_username) = u.username_lower) AS total_tableros,
          (SELECT COUNT(*)::int FROM respuestas re WHERE LOWER(re.autor_username) = u.username_lower) AS total_respuestas,
          (SELECT COUNT(*)::int FROM mensajes_privados mp WHERE mp.de_id = u.user_id) AS total_mps
        FROM usuarios_registrados u
        LEFT JOIN usuarios_privacidad p ON p.user_id = u.user_id
        ORDER BY u.id DESC
      `),
      pool.query(`
        SELECT no, titulo, descripcion, nombre, autor_id, autor_username, fecha
        FROM tableros
        ORDER BY no DESC
      `),
      pool.query(`
        SELECT no, tablero, titulo, nombre, autor_id, autor_username, fecha
        FROM posts
        ORDER BY no DESC
        LIMIT 100
      `),
      pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM usuarios_registrados) AS usuarios,
          (SELECT COUNT(*)::int FROM tableros) AS tableros,
          (SELECT COUNT(*)::int FROM posts) AS posts,
          (SELECT COUNT(*)::int FROM respuestas) AS respuestas,
          (SELECT COUNT(*)::int FROM mensajes_privados) AS mensajes_privados,
          (SELECT COUNT(*)::int FROM solicitudes) AS solicitudes
      `)
    ]);

    res.json({
      stats: statsRes.rows[0],
      usuarios: usuariosRes.rows,
      tableros: tablerosRes.rows,
      posts: postsRes.rows
    });
  } catch (err) {
    console.error('Error al consultar base de datos admin:', err);
    res.status(500).json({ error: 'No se pudo leer la base de datos.' });
  }
});

app.delete('/api/admin/usuarios/:id', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor || !actor.esCuenta || !actor.esAdmin) {
      return res.status(403).json({ error: 'Acceso denegado.' });
    }

    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'ID de usuario inválido.' });
    if (id === actor.cuentaId) {
      return res.status(400).json({ error: 'No puedes eliminar tu propia cuenta de administrador.' });
    }

    const uRes = await pool.query('SELECT user_id, username_lower FROM usuarios_registrados WHERE id = $1', [id]);
    const u = uRes.rows[0];
    if (!u) return res.status(404).json({ error: 'El usuario no existe.' });

    await pool.query('DELETE FROM usuarios_registrados WHERE id = $1', [id]);
    await pool.query('DELETE FROM usuarios_privacidad WHERE user_id = $1', [u.user_id]);
    await pool.query('DELETE FROM solicitudes WHERE de_id = $1 OR para_id = $1', [u.user_id]);
    await pool.query('DELETE FROM mensajes_privados WHERE de_id = $1 OR para_id = $1', [u.user_id]);
    await pool.query('UPDATE posts SET autor_username = NULL WHERE LOWER(autor_username) = $1', [u.username_lower]);
    await pool.query('UPDATE tableros SET autor_username = NULL WHERE LOWER(autor_username) = $1', [u.username_lower]);
    await pool.query('UPDATE respuestas SET autor_username = NULL WHERE LOWER(autor_username) = $1', [u.username_lower]);

    res.json({ ok: true });
  } catch (err) {
    console.error('Error al eliminar usuario desde admin:', err);
    res.status(500).json({ error: 'No se pudo eliminar la cuenta.' });
  }
});

app.post('/api/auth/enviar-codigo', limitadorAuth, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim();
    if (!esEmailValido(email)) {
      return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });
    }

    const emailLower = email.toLowerCase();
    const yaRegistrado = await pool.query(
      'SELECT id FROM usuarios_registrados WHERE LOWER(email) = $1',
      [emailLower]
    );
    if (yaRegistrado.rows.length > 0) {
      return res.status(409).json({ error: 'Ese correo electrónico ya está asociado a una cuenta.' });
    }

    const previo = await pool.query(
      'SELECT enviado_en FROM codigos_verificacion WHERE email_lower = $1',
      [emailLower]
    );
    const ahora = Date.now();
    if (previo.rows[0] && (ahora - Number(previo.rows[0].enviado_en)) < 45 * 1000) {
      return res.status(429).json({ error: 'Espera 45 segundos antes de pedir otro código.' });
    }

    const codigo = String(crypto.randomInt(100000, 1000000));
    const codigoHash = hashearCodigo(emailLower, codigo);
    const expiraEn = ahora + 15 * 60 * 1000;

    await pool.query(
      `INSERT INTO codigos_verificacion (email_lower, email_original, codigo_hash, expira_en, intentos, enviado_en)
       VALUES ($1, $2, $3, $4, 0, $5)
       ON CONFLICT (email_lower) DO UPDATE
       SET email_original = $2, codigo_hash = $3, expira_en = $4, intentos = 0, enviado_en = $5`,
      [emailLower, email, codigoHash, expiraEn, ahora]
    );

    const envio = await enviarCorreoVerificacion(email, codigo);
    if (!envio.ok) {
      if (envio.sinConfigurar) {
        return res.status(503).json({
          error: 'El servidor aún no tiene configurada BREVO_API_KEY o RESEND_API_KEY en Render.'
        });
      }
      return res.status(502).json({
        error: envio.mensajeError || 'No se pudo enviar el correo. Verifica la dirección e intenta nuevamente.'
      });
    }

    res.json({ ok: true, mensaje: 'Código enviado a tu correo. Revisa tu bandeja de entrada o spam.' });
  } catch (err) {
    console.error('Error al enviar código de verificación:', err);
    res.status(500).json({ error: 'Error al procesar el envío del código.' });
  }
});

app.post('/api/auth/registro', limitadorPublicar, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const email = String(req.body.email || '').trim();
    const codigo = String(req.body.codigo || '').trim();
    const password = String(req.body.password || '');
    const passwordConfirm = String(req.body.passwordConfirm || '');

    if (username.length < 1 || username.length > 18) {
      return res.status(400).json({
        error: 'El usuario debe tener entre 1 y 18 caracteres.'
      });
    }
    if (!esEmailValido(email)) {
      return res.status(400).json({
        error: 'Ingresa un correo electrónico válido.'
      });
    }
    if (!/^\d{6}$/.test(codigo)) {
      return res.status(400).json({
        error: 'Ingresa el código de verificación de 6 dígitos enviado a tu correo.'
      });
    }
    if (password.length < 1 || password.length > 18) {
      return res.status(400).json({
        error: 'La contraseña debe tener entre 1 y 18 caracteres.'
      });
    }
    if (password !== passwordConfirm) {
      return res.status(400).json({
        error: 'Las contraseñas no coinciden.'
      });
    }

    const emailLower = email.toLowerCase();
    const verifRes = await pool.query(
      'SELECT * FROM codigos_verificacion WHERE email_lower = $1',
      [emailLower]
    );
    const verif = verifRes.rows[0];
    if (!verif) {
      return res.status(400).json({ error: 'Primero solicita un código de verificación para tu correo.' });
    }
    if (Date.now() > Number(verif.expira_en)) {
      await pool.query('DELETE FROM codigos_verificacion WHERE email_lower = $1', [emailLower]);
      return res.status(400).json({ error: 'El código venció. Solicita uno nuevo.' });
    }
    if (verif.intentos >= 5) {
      await pool.query('DELETE FROM codigos_verificacion WHERE email_lower = $1', [emailLower]);
      return res.status(400).json({ error: 'Demasiados intentos fallidos. Solicita un código nuevo.' });
    }
    if (hashearCodigo(emailLower, codigo) !== verif.codigo_hash) {
      await pool.query('UPDATE codigos_verificacion SET intentos = intentos + 1 WHERE email_lower = $1', [emailLower]);
      return res.status(400).json({ error: 'El código de verificación es incorrecto.' });
    }

    const existe = await pool.query(
      'SELECT id FROM usuarios_registrados WHERE username_lower = $1 OR LOWER(email) = $2',
      [username.toLowerCase(), emailLower]
    );
    if (existe.rows.length > 0) {
      return res.status(409).json({ error: 'Ese nombre de usuario o correo ya está en uso.' });
    }

    const { salt, hash } = hashearPassword(password);
    const userId = crypto.createHash('sha256')
      .update('daithona_account_' + username.toLowerCase() + '_' + Date.now())
      .digest('hex')
      .slice(0, 5);
    const creadoEn = new Date().toISOString();
    const esAdminNuevo = Boolean(
      (ADMIN_EMAIL && emailLower === ADMIN_EMAIL) ||
      (ADMIN_USERNAME && username.toLowerCase() === ADMIN_USERNAME)
    );

    const ins = await pool.query(
      `INSERT INTO usuarios_registrados (username, username_lower, email, es_admin, password_hash, password_salt, user_id, creado_en)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, username, username_lower, email, es_admin, user_id, avatar, banner, bio, creado_en`,
      [username, username.toLowerCase(), email, esAdminNuevo, hash, salt, userId, creadoEn]
    );
    const usuario = ins.rows[0];

    await pool.query('DELETE FROM codigos_verificacion WHERE email_lower = $1', [emailLower]);

    const sessionToken = 'sess_' + crypto.randomBytes(24).toString('hex');
    await pool.query(
      'INSERT INTO sesiones_cuenta (token, usuario_id, creado_en) VALUES ($1, $2, $3)',
      [sessionToken, usuario.id, creadoEn]
    );

    res.status(201).json({
      sessionToken,
      cuenta: {
        username: usuario.username,
        userId: usuario.user_id,
        avatar: usuario.avatar,
        banner: usuario.banner,
        bio: usuario.bio,
        creadoEn: usuario.creado_en,
        esAdmin: esUsuarioAdmin(usuario)
      }
    });
  } catch (err) {
    console.error('Error en registro:', err);
    res.status(500).json({ error: 'No se pudo crear la cuenta.' });
  }
});

app.post('/api/auth/login', limitadorAuth, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');

    if (!username || !password) {
      return res.status(400).json({ error: 'Completa usuario y contraseña.' });
    }

    const uRes = await pool.query(
      'SELECT * FROM usuarios_registrados WHERE username_lower = $1',
      [username.toLowerCase()]
    );
    const usuario = uRes.rows[0];
    if (!usuario || !verificarPassword(password, usuario.password_salt, usuario.password_hash)) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }

    const sessionToken = 'sess_' + crypto.randomBytes(24).toString('hex');
    await pool.query(
      'INSERT INTO sesiones_cuenta (token, usuario_id, creado_en) VALUES ($1, $2, $3)',
      [sessionToken, usuario.id, new Date().toISOString()]
    );

    res.json({
      sessionToken,
      cuenta: {
        username: usuario.username,
        userId: usuario.user_id,
        avatar: usuario.avatar,
        banner: usuario.banner,
        bio: usuario.bio,
        creadoEn: usuario.creado_en,
        esAdmin: esUsuarioAdmin(usuario)
      }
    });
  } catch (err) {
    console.error('Error en login:', err);
    res.status(500).json({ error: 'Error al iniciar sesión.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const sessionToken = String(req.headers['x-session-token'] || '').trim();
    if (sessionToken) {
      await pool.query('DELETE FROM sesiones_cuenta WHERE token = $1', [sessionToken]);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al cerrar sesión.' });
  }
});

app.post(
  '/api/perfil/editar',
  limitadorPublicar,
  upload.fields([{ name: 'avatar', maxCount: 1 }, { name: 'banner', maxCount: 1 }]),
  async (req, res) => {
    try {
      const actor = await resolverActor(req);
      if (!actor || !actor.esCuenta) {
        return res.status(401).json({ error: 'Debes iniciar sesión con una cuenta para editar tu perfil.' });
      }

      const bio = String(req.body.bio !== undefined ? req.body.bio : actor.bio).trim().slice(0, 300);
      let nuevoAvatar = actor.avatar;
      let nuevoBanner = actor.banner;

      if (req.body.quitarAvatar === '1') nuevoAvatar = null;
      if (req.body.quitarBanner === '1') nuevoBanner = null;

      if (req.files && req.files.avatar && req.files.avatar[0]) {
        const checkAv = archivoADataUrlSegura(req.files.avatar[0]);
        if (checkAv.error) return res.status(400).json({ error: 'Avatar inválido: ' + checkAv.error });
        nuevoAvatar = checkAv.dataUrl;
      }

      if (req.files && req.files.banner && req.files.banner[0]) {
        const checkBn = archivoADataUrlSegura(req.files.banner[0]);
        if (checkBn.error) return res.status(400).json({ error: 'Banner inválido: ' + checkBn.error });
        nuevoBanner = checkBn.dataUrl;
      }

      await pool.query(
        'UPDATE usuarios_registrados SET avatar = $1, banner = $2, bio = $3 WHERE id = $4',
        [nuevoAvatar, nuevoBanner, bio, actor.cuentaId]
      );

      res.json({
        ok: true,
        cuenta: {
          username: actor.username,
          userId: actor.userId,
          avatar: nuevoAvatar,
          banner: nuevoBanner,
          bio,
          creadoEn: actor.creadoEn,
          esAdmin: actor.esAdmin
        }
      });
    } catch (err) {
      console.error('Error al editar perfil:', err);
      res.status(500).json({ error: 'No se pudo actualizar el perfil.' });
    }
  }
);

app.get('/api/perfiles/:username', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    const miId = actor ? actor.userId : null;
    const uname = String(req.params.username || '').trim().toLowerCase();

    const uRes = await pool.query(
      'SELECT username, user_id, avatar, banner, bio, creado_en FROM usuarios_registrados WHERE username_lower = $1',
      [uname]
    );
    const perfil = uRes.rows[0];
    if (!perfil) {
      return res.status(404).json({ error: 'El perfil solicitado no existe.' });
    }

    const [privRes, tabsRes, postsRes, respCountRes] = await Promise.all([
      pool.query('SELECT ocultar_mp FROM usuarios_privacidad WHERE user_id = $1', [perfil.user_id]),
      pool.query(
        'SELECT no, titulo, descripcion, fecha FROM tableros WHERE LOWER(autor_username) = $1 ORDER BY no DESC',
        [uname]
      ),
      pool.query(
        `SELECT p.no, p.tablero, p.titulo, p.contenido, p.thumb, p.fecha, p.bump,
                (SELECT COUNT(*)::int FROM respuestas r WHERE r.post_no = p.no) AS total_respuestas
         FROM posts p
         WHERE LOWER(p.autor_username) = $1
         ORDER BY p.no DESC`,
        [uname]
      ),
      pool.query(
        'SELECT COUNT(*)::int AS total FROM respuestas WHERE LOWER(autor_username) = $1',
        [uname]
      )
    ]);

    const ocultarMp = privRes.rows[0] ? Boolean(privRes.rows[0].ocultar_mp) : false;
    const esMio = Boolean(miId && perfil.user_id === miId);

    res.json({
      perfil: {
        username: perfil.username,
        avatar: perfil.avatar,
        banner: perfil.banner,
        bio: perfil.bio,
        creadoEn: perfil.creado_en,
        es_mio: esMio,
        permite_mp: Boolean(!ocultarMp && !esMio),
        stats: {
          tableros: tabsRes.rows.length,
          posts: postsRes.rows.length,
          respuestas: respCountRes.rows[0] ? respCountRes.rows[0].total : 0
        }
      },
      tableros: tabsRes.rows,
      posts: postsRes.rows
    });
  } catch (err) {
    console.error('Error al cargar perfil público:', err);
    res.status(500).json({ error: 'No se pudo cargar el perfil.' });
  }
});

app.post('/api/usuario/privacidad', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token de sesión inválido.' });

    const ocultar = Boolean(req.body.ocultar);
    await pool.query(
      `INSERT INTO usuarios_privacidad (user_id, ocultar_mp)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET ocultar_mp = $2`,
      [actor.userId, ocultar]
    );
    res.json({ ok: true, ocultar_mp: ocultar });
  } catch (err) {
    console.error('Error en privacidad:', err);
    res.status(500).json({ error: 'No se pudo actualizar la privacidad.' });
  }
});

// 7. Obtener datos públicos del foro
app.get('/api/datos', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    const miId = actor ? actor.userId : null;

    const [privRes, usersRes, tabRes, postRes, respRes] = await Promise.all([
      pool.query('SELECT user_id, ocultar_mp FROM usuarios_privacidad'),
      pool.query('SELECT username_lower, avatar FROM usuarios_registrados'),
      pool.query('SELECT no, titulo, descripcion, nombre, autor_id, autor_username, thumb, fecha FROM tableros ORDER BY no DESC'),
      pool.query('SELECT no, tablero, titulo, contenido, nombre, autor_id, autor_username, thumb, fecha, bump FROM posts ORDER BY bump DESC'),
      pool.query('SELECT no, post_no, nombre, autor_id, autor_username, contenido, imagen, fecha, padre FROM respuestas ORDER BY no ASC')
    ]);

    const ocultarMap = {};
    privRes.rows.forEach((u) => {
      if (u.ocultar_mp) ocultarMap[u.user_id] = true;
    });

    const avatarMap = {};
    usersRes.rows.forEach((u) => {
      if (u.avatar) avatarMap[u.username_lower] = u.avatar;
    });

    const mapaRespuestas = {};
    respRes.rows.forEach((r) => {
      if (!mapaRespuestas[r.post_no]) mapaRespuestas[r.post_no] = [];
      const esMio = Boolean(miId && r.autor_id === miId);
      const permiteMp = Boolean(!ocultarMap[r.autor_id] && (!miId || r.autor_id !== miId));
      const uname = r.autor_username || null;
      mapaRespuestas[r.post_no].push({
        no: r.no,
        nombre: uname || r.nombre,
        autor_username: uname,
        autor_avatar: uname ? (avatarMap[uname.toLowerCase()] || null) : null,
        es_mio: esMio,
        permite_mp: permiteMp,
        contenido: r.contenido,
        imagen: r.imagen,
        fecha: r.fecha,
        padre: r.padre
      });
    });

    const tablerosSeguros = tabRes.rows.map((t) => {
      const uname = t.autor_username || null;
      return {
        no: t.no,
        titulo: t.titulo,
        descripcion: t.descripcion,
        nombre: uname || t.nombre,
        autor_username: uname,
        autor_avatar: uname ? (avatarMap[uname.toLowerCase()] || null) : null,
        es_mio: Boolean(miId && t.autor_id === miId),
        permite_mp: Boolean(!ocultarMap[t.autor_id] && (!miId || t.autor_id !== miId)),
        thumb: t.thumb,
        fecha: t.fecha
      };
    });

    const postsCompletos = postRes.rows.map((p) => {
      const uname = p.autor_username || null;
      return {
        no: p.no,
        tablero: p.tablero,
        titulo: p.titulo,
        contenido: p.contenido,
        nombre: uname || p.nombre,
        autor_username: uname,
        autor_avatar: uname ? (avatarMap[uname.toLowerCase()] || null) : null,
        es_mio: Boolean(miId && p.autor_id === miId),
        permite_mp: Boolean(!ocultarMap[p.autor_id] && (!miId || p.autor_id !== miId)),
        thumb: p.thumb,
        fecha: p.fecha,
        bump: p.bump,
        respuestas: mapaRespuestas[p.no] || []
      };
    });

    res.json({ tableros: tablerosSeguros, posts: postsCompletos });
  } catch (err) {
    console.error('Error al cargar /api/datos:', err);
    res.status(500).json({ error: 'Error al cargar los datos del foro.' });
  }
});

// Crear tablero
app.post('/api/tableros', limitadorPublicar, upload.single('thumbnail'), async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const titulo = (req.body.titulo || '').trim().slice(0, 100);
    const descripcion = (req.body.contenido || '').trim().slice(0, 2000);
    const nombre = actor.esCuenta
      ? actor.username
      : ((req.body.nombre || '').trim().slice(0, 30) || 'anónimo');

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
      'INSERT INTO tableros (no, titulo, descripcion, nombre, autor_id, autor_token, autor_username, thumb, fecha) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [no, titulo, descripcion, nombre, actor.userId, actor.authToken, actor.username, imgCheck.dataUrl, fecha]
    );

    res.status(201).json({
      no,
      titulo,
      descripcion,
      nombre,
      autor_username: actor.username,
      autor_avatar: actor.avatar,
      es_mio: true,
      permite_mp: false,
      thumb: imgCheck.dataUrl,
      fecha
    });
  } catch (err) {
    console.error('Error al crear tablero:', err);
    res.status(500).json({ error: 'No se pudo crear el tablero.' });
  }
});

// Borrar tablero
app.delete('/api/tableros/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de tablero inválido.' });

    const actor = await resolverActor(req);
    const tabRes = await pool.query('SELECT autor_token, autor_id FROM tableros WHERE no = $1', [no]);
    const tablero = tabRes.rows[0];
    if (!tablero) return res.status(404).json({ error: 'El tablero no existe.' });

    const esAutor = actor && (tablero.autor_token === actor.authToken || tablero.autor_id === actor.userId);
    const esAdmin = Boolean(actor && actor.esCuenta && actor.esAdmin);
    if (!esAutor && !esAdmin) {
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
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const titulo = (req.body.titulo || '').trim().slice(0, 100);
    const contenido = (req.body.contenido || '').trim().slice(0, 5000);
    const nombre = actor.esCuenta
      ? actor.username
      : ((req.body.nombre || '').trim().slice(0, 30) || 'anónimo');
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
      'INSERT INTO posts (no, tablero, titulo, contenido, nombre, autor_id, autor_token, autor_username, thumb, fecha, bump) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [no, tablero, titulo, contenido, nombre, actor.userId, actor.authToken, actor.username, imgCheck.dataUrl, fecha, fecha]
    );

    res.status(201).json({
      no,
      tablero,
      titulo,
      contenido,
      nombre,
      autor_username: actor.username,
      autor_avatar: actor.avatar,
      es_mio: true,
      permite_mp: false,
      thumb: imgCheck.dataUrl,
      fecha,
      bump: fecha,
      respuestas: []
    });
  } catch (err) {
    console.error('Error al crear post:', err);
    res.status(500).json({ error: 'No se pudo publicar el post.' });
  }
});

// Borrar publicación
app.delete('/api/posts/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de publicación inválido.' });

    const actor = await resolverActor(req);
    const postRes = await pool.query('SELECT autor_token, autor_id FROM posts WHERE no = $1', [no]);
    const post = postRes.rows[0];
    if (!post) return res.status(404).json({ error: 'La publicación no existe.' });

    const esAutor = actor && (post.autor_token === actor.authToken || post.autor_id === actor.userId);
    const esAdmin = Boolean(actor && actor.esCuenta && actor.esAdmin);
    if (!esAutor && !esAdmin) {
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
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const postNo = parseInt(req.params.no, 10);
    if (!postNo) return res.status(400).json({ error: 'Hilo no válido.' });

    const contenido = (req.body.comentario || '').trim().slice(0, 3000);
    const nombre = actor.esCuenta
      ? actor.username
      : ((req.body.nombre || '').trim().slice(0, 30) || 'anónimo');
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
      'INSERT INTO respuestas (no, post_no, nombre, autor_id, autor_token, autor_username, contenido, imagen, fecha, padre) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [no, postNo, nombre, actor.userId, actor.authToken, actor.username, contenido, imgCheck.dataUrl, fecha, padre]
    );

    await pool.query('UPDATE posts SET bump = $1 WHERE no = $2', [fecha, postNo]);

    res.status(201).json({
      no,
      nombre,
      autor_username: actor.username,
      autor_avatar: actor.avatar,
      es_mio: true,
      permite_mp: false,
      contenido,
      imagen: imgCheck.dataUrl,
      fecha,
      padre
    });
  } catch (err) {
    console.error('Error al crear respuesta:', err);
    res.status(500).json({ error: 'No se pudo enviar la respuesta.' });
  }
});

// Borrar respuesta
app.delete('/api/respuestas/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de comentario inválido.' });

    const actor = await resolverActor(req);
    const respRes = await pool.query('SELECT autor_token, autor_id FROM respuestas WHERE no = $1', [no]);
    const resp = respRes.rows[0];
    if (!resp) return res.status(404).json({ error: 'El comentario no existe.' });

    const esAutor = actor && (resp.autor_token === actor.authToken || resp.autor_id === actor.userId);
    const esAdmin = Boolean(actor && actor.esCuenta && actor.esAdmin);
    if (!esAutor && !esAdmin) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este comentario.' });
    }

    await pool.query('DELETE FROM respuestas WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al borrar respuesta:', err);
    res.status(500).json({ error: 'Error al borrar el comentario.' });
  }
});

// 8. Sistema de Solicitudes y Mensajes Privados (MP)
app.get('/api/mp/bandeja', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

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

    res.json({
      miId,
      ocultarMp,
      cuenta: actor.esCuenta
        ? {
            username: actor.username,
            userId: actor.userId,
            avatar: actor.avatar,
            banner: actor.banner,
            bio: actor.bio,
            creadoEn: actor.creadoEn,
            esAdmin: actor.esAdmin
          }
        : null,
      pendientes: pendRes.rows,
      contactos
    });
  } catch (err) {
    console.error('Error al cargar bandeja MP:', err);
    res.status(500).json({ error: 'Error al cargar mensajes privados.' });
  }
});

app.post('/api/mp/solicitar', limitadorPublicar, async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

    const tipo = req.body.tipo;
    const no = parseInt(req.body.no, 10);
    const usernameDestino = String(req.body.username || '').trim().toLowerCase();
    const miNombre = actor.esCuenta
      ? `@${actor.username}`
      : ((req.body.miNombre || '').trim().slice(0, 30) || 'anónimo');

    let paraId = null;

    if (tipo === 'perfil' && usernameDestino) {
      const uRes = await pool.query(
        'SELECT user_id FROM usuarios_registrados WHERE username_lower = $1',
        [usernameDestino]
      );
      if (uRes.rows.length === 0) return res.status(404).json({ error: 'El usuario no existe.' });
      paraId = uRes.rows[0].user_id;
    } else {
      if (!no || !['post', 'respuesta', 'tablero'].includes(tipo)) {
        return res.status(400).json({ error: 'Publicación de destino no válida.' });
      }
      const tabla = tipo === 'post' ? 'posts' : tipo === 'respuesta' ? 'respuestas' : 'tableros';
      const itemRes = await pool.query(`SELECT autor_id FROM ${tabla} WHERE no = $1`, [no]);
      if (itemRes.rows.length === 0) {
        return res.status(404).json({ error: 'La publicación ya no existe.' });
      }
      paraId = itemRes.rows[0].autor_id;
    }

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
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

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
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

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
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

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
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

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
      console.log(`Servidor de Daithona v2.4 corriendo en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Error crítico al iniciar la base de datos:', err);
    process.exit(1);
  });
