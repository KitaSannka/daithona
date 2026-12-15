/* =====================================================
   DAITHONA - server.js (v2.6 Completo)
   Backend permanente con PostgreSQL (Neon), cuentas
   verificadas por correo (Brevo o Resend), sistema de
   amigos, privacidad de cuenta, chats y roles de
   administrador y moderador.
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

// Proveedores de correo (Brevo o Resend)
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
      es_moderador BOOLEAN NOT NULL DEFAULT FALSE,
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
    CREATE TABLE IF NOT EXISTS auditoria_actividad (
      id SERIAL PRIMARY KEY,
      actor_id TEXT,
      actor_username TEXT,
      accion TEXT NOT NULL,
      detalle TEXT NOT NULL DEFAULT '',
      ip TEXT,
      user_agent TEXT,
      idioma TEXT,
      fecha TEXT NOT NULL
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
    CREATE TABLE IF NOT EXISTS bitacora_entregas (
      no INTEGER PRIMARY KEY,
      post_no INTEGER NOT NULL REFERENCES posts(no) ON DELETE CASCADE,
      contenido TEXT NOT NULL,
      imagen TEXT,
      fecha TEXT NOT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios_privacidad (
      user_id TEXT PRIMARY KEY,
      ocultar_mp BOOLEAN NOT NULL DEFAULT FALSE,
      cuenta_privada BOOLEAN NOT NULL DEFAULT FALSE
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
  await pool.query(`ALTER TABLE usuarios_registrados ADD COLUMN IF NOT EXISTS es_moderador BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE usuarios_registrados ADD COLUMN IF NOT EXISTS ultima_conexion TEXT`);
  await pool.query(`ALTER TABLE usuarios_registrados ADD COLUMN IF NOT EXISTS ultima_ip TEXT`);
  await pool.query(`ALTER TABLE usuarios_registrados ADD COLUMN IF NOT EXISTS ultimo_user_agent TEXT`);
  await pool.query(`ALTER TABLE usuarios_registrados ADD COLUMN IF NOT EXISTS total_inicios_sesion INTEGER NOT NULL DEFAULT 1`);
  await pool.query(`ALTER TABLE sesiones_cuenta ADD COLUMN IF NOT EXISTS ip TEXT`);
  await pool.query(`ALTER TABLE sesiones_cuenta ADD COLUMN IF NOT EXISTS user_agent TEXT`);
  await pool.query(`ALTER TABLE usuarios_privacidad ADD COLUMN IF NOT EXISTS cuenta_privada BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE tableros ADD COLUMN IF NOT EXISTS autor_username TEXT`);
  await pool.query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS autor_username TEXT`);
  await pool.query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS tipo TEXT NOT NULL DEFAULT 'post'`);
  await pool.query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS permite_comentarios BOOLEAN NOT NULL DEFAULT TRUE`);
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
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_bitacora_entregas_post_no ON bitacora_entregas (post_no, no ASC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mp_participantes ON mensajes_privados (de_id, para_id, id DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_auditoria_fecha ON auditoria_actividad (id DESC)`);

  console.log('Base de datos PostgreSQL (Neon) verificada sin pérdida de datos.');
}

function extraerMetadatosReq(req) {
  const ip = req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
    : (req.socket && req.socket.remoteAddress) || 'desconocida';
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 260);
  const idioma = String(req.headers['accept-language'] || '').split(',')[0].trim().slice(0, 32);
  return { ip, userAgent, idioma };
}

async function registrarAuditoria(req, actor, accion, detalle) {
  try {
    const meta = extraerMetadatosReq(req);
    await pool.query(
      `INSERT INTO auditoria_actividad (actor_id, actor_username, accion, detalle, ip, user_agent, idioma, fecha)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        actor ? actor.userId : null,
        actor && actor.username ? actor.username : null,
        String(accion || '').slice(0, 60),
        String(detalle || '').slice(0, 300),
        meta.ip,
        meta.userAgent,
        meta.idioma,
        new Date().toISOString()
      ]
    );
  } catch (e) {
    // No interrumpir el flujo principal si falla el log
  }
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

function esStaff(actor) {
  return Boolean(actor && actor.esCuenta && (actor.esAdmin || actor.esModerador));
}

async function enviarCorreoVerificacion(emailDestino, codigo) {
  const asunto = `Código de verificación de Daithona: ${codigo}`;
  const texto = `Hola,\n\nTu código de verificación para crear tu cuenta en Daithona es: ${codigo}\n\nEste código vence en 15 minutos.`;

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
        return { ok: false, sinConfigurar: false, mensajeError: 'La clave BREVO_API_KEY en Render es inválida.' };
      }
      return {
        ok: false,
        sinConfigurar: false,
        mensajeError: 'Brevo no pudo enviar el correo. Verifica que BREVO_FROM_EMAIL esté confirmado en Senders.'
      };
    }

    return { ok: true };
  }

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
        return { ok: false, sinConfigurar: false, mensajeError: 'La clave RESEND_API_KEY en Render es inválida.' };
      }
      if (respuesta.status === 403 && (detalle.includes('testing emails') || detalle.includes('verify a domain'))) {
        return {
          ok: false,
          sinConfigurar: false,
          mensajeError: 'Modo prueba de Resend: configura Brevo en Render o verifica un dominio propio en Resend.'
        };
      }
      return { ok: false, sinConfigurar: false, mensajeError: 'Resend no pudo enviar el correo.' };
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
      `SELECT u.id, u.username, u.username_lower, u.email, u.es_admin, u.es_moderador, u.user_id, u.avatar, u.banner, u.bio, u.creado_en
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
        esModerador: Boolean(u.es_moderador),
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
    esModerador: false,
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

// Helper: obtiene el conjunto de user_id que son amigos (solicitud aceptada) de miId
async function obtenerSetAmigos(miId) {
  const set = new Set();
  if (!miId) return set;
  const res = await pool.query(
    `SELECT de_id, para_id FROM solicitudes
     WHERE (de_id = $1 OR para_id = $1) AND estado = 'aceptada'`,
    [miId]
  );
  res.rows.forEach((r) => {
    set.add(r.de_id === miId ? r.para_id : r.de_id);
  });
  return set;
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

// 6. Rutas de Administrador (Base de Datos y Designación de Moderadores)
app.get('/api/admin/base-datos', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor || !actor.esCuenta || !actor.esAdmin) {
      return res.status(403).json({ error: 'Acceso denegado. Esta cuenta no tiene permisos de administrador.' });
    }

    const [usuariosRes, tablerosRes, postsRes, auditoriaRes, statsRes] = await Promise.all([
      pool.query(`
        SELECT
          u.id,
          u.username,
          u.email,
          u.es_admin,
          u.es_moderador,
          u.user_id,
          u.avatar,
          u.banner,
          u.bio,
          u.creado_en,
          u.ultima_conexion,
          u.ultima_ip,
          u.ultimo_user_agent,
          COALESCE(u.total_inicios_sesion, 1) AS total_inicios_sesion,
          COALESCE(p.ocultar_mp, FALSE) AS ocultar_mp,
          COALESCE(p.cuenta_privada, FALSE) AS cuenta_privada,
          (SELECT COUNT(*)::int FROM posts po WHERE LOWER(po.autor_username) = u.username_lower AND po.tipo = 'post') AS total_posts,
          (SELECT COUNT(*)::int FROM posts po WHERE LOWER(po.autor_username) = u.username_lower AND po.tipo = 'bitacora') AS total_blogs,
          (SELECT COUNT(*)::int FROM tableros ta WHERE LOWER(ta.autor_username) = u.username_lower) AS total_tableros,
          (SELECT COUNT(*)::int FROM respuestas re WHERE LOWER(re.autor_username) = u.username_lower) AS total_respuestas,
          (SELECT COUNT(*)::int FROM mensajes_privados mp WHERE mp.de_id = u.user_id) AS total_mps_enviados,
          (SELECT COUNT(*)::int FROM mensajes_privados mp WHERE mp.para_id = u.user_id) AS total_mps_recibidos,
          (SELECT COUNT(*)::int FROM solicitudes s WHERE (s.de_id = u.user_id OR s.para_id = u.user_id) AND s.estado = 'aceptada') AS total_amigos,
          (SELECT COUNT(*)::int FROM sesiones_cuenta sc WHERE sc.usuario_id = u.id) AS sesiones_activas
        FROM usuarios_registrados u
        LEFT JOIN usuarios_privacidad p ON p.user_id = u.user_id
        ORDER BY u.id DESC
      `),
      pool.query(`
        SELECT no, titulo, descripcion, nombre, autor_id, autor_username, fecha,
               (SELECT COUNT(*)::int FROM posts p WHERE p.tablero = tableros.no) AS total_posts
        FROM tableros
        ORDER BY no DESC
      `),
      pool.query(`
        SELECT no, tablero, tipo, permite_comentarios, titulo, nombre, autor_id, autor_username, fecha, bump,
               (SELECT COUNT(*)::int FROM respuestas r WHERE r.post_no = posts.no) AS total_respuestas,
               (SELECT COUNT(*)::int FROM bitacora_entregas be WHERE be.post_no = posts.no) AS total_partes
        FROM posts
        ORDER BY no DESC
        LIMIT 150
      `),
      pool.query(`
        SELECT id, actor_id, actor_username, accion, detalle, ip, user_agent, idioma, fecha
        FROM auditoria_actividad
        ORDER BY id DESC
        LIMIT 200
      `),
      pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM usuarios_registrados) AS usuarios,
          (SELECT COUNT(*)::int FROM usuarios_registrados WHERE es_moderador = TRUE) AS moderadores,
          (SELECT COUNT(*)::int FROM tableros) AS tableros,
          (SELECT COUNT(*)::int FROM posts WHERE tipo = 'post') AS posts,
          (SELECT COUNT(*)::int FROM posts WHERE tipo = 'bitacora') AS blogs,
          (SELECT COUNT(*)::int FROM bitacora_entregas) AS entregas_blog,
          (SELECT COUNT(*)::int FROM respuestas) AS respuestas,
          (SELECT COUNT(*)::int FROM mensajes_privados) AS mensajes_privados,
          (SELECT COUNT(*)::int FROM solicitudes WHERE estado = 'aceptada') AS amistades_activas,
          (SELECT COUNT(*)::int FROM solicitudes WHERE estado = 'pendiente') AS solicitudes_pendientes,
          (SELECT COUNT(*)::int FROM sesiones_cuenta) AS sesiones_activas,
          (SELECT COUNT(DISTINCT ip)::int FROM auditoria_actividad WHERE ip IS NOT NULL) AS ips_unicas
      `)
    ]);

    res.json({
      stats: statsRes.rows[0],
      usuarios: usuariosRes.rows,
      tableros: tablerosRes.rows,
      posts: postsRes.rows,
      auditoria: auditoriaRes.rows
    });
  } catch (err) {
    console.error('Error al consultar base de datos admin:', err);
    res.status(500).json({ error: 'No se pudo leer la base de datos.' });
  }
});

// Designar o quitar rol de moderador a una cuenta registrada (solo administrador)
app.post('/api/admin/usuarios/:id/moderador', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor || !actor.esCuenta || !actor.esAdmin) {
      return res.status(403).json({ error: 'Acceso denegado. Solo el administrador puede designar moderadores.' });
    }

    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'ID de usuario inválido.' });
    if (id === actor.cuentaId) {
      return res.status(400).json({ error: 'No puedes cambiar el rol de tu propia cuenta administradora.' });
    }

    const uRes = await pool.query('SELECT id, username, es_admin FROM usuarios_registrados WHERE id = $1', [id]);
    const u = uRes.rows[0];
    if (!u) return res.status(404).json({ error: 'El usuario no existe.' });
    if (u.es_admin) {
      return res.status(400).json({ error: 'No se puede modificar el rol de una cuenta administradora.' });
    }

    const esModerador = Boolean(req.body.esModerador);
    await pool.query('UPDATE usuarios_registrados SET es_moderador = $1 WHERE id = $2', [esModerador, id]);
    await registrarAuditoria(req, actor, esModerador ? 'designar_moderador' : 'quitar_moderador', `@${u.username}`);

    res.json({ ok: true, id, username: u.username, es_moderador: esModerador });
  } catch (err) {
    console.error('Error al cambiar rol de moderador:', err);
    res.status(500).json({ error: 'No se pudo actualizar el rol de moderador.' });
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

// Buscador de usuarios registrados para agregar amigos
app.get('/api/usuarios/buscar', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    const miId = actor ? actor.userId : null;
    const q = String(req.query.q || '').trim().toLowerCase().replace(/^@+/, '');

    let uRes;
    if (q) {
      uRes = await pool.query(
        `SELECT u.username, u.user_id, u.avatar, u.bio, u.es_admin, u.es_moderador,
                COALESCE(p.ocultar_mp, FALSE) AS ocultar_mp,
                COALESCE(p.cuenta_privada, FALSE) AS cuenta_privada
         FROM usuarios_registrados u
         LEFT JOIN usuarios_privacidad p ON p.user_id = u.user_id
         WHERE u.username_lower LIKE $1 OR LOWER(u.bio) LIKE $1
         ORDER BY u.username_lower ASC
         LIMIT 30`,
        ['%' + q + '%']
      );
    } else {
      uRes = await pool.query(
        `SELECT u.username, u.user_id, u.avatar, u.bio, u.es_admin, u.es_moderador,
                COALESCE(p.ocultar_mp, FALSE) AS ocultar_mp,
                COALESCE(p.cuenta_privada, FALSE) AS cuenta_privada
         FROM usuarios_registrados u
         LEFT JOIN usuarios_privacidad p ON p.user_id = u.user_id
         ORDER BY u.id DESC
         LIMIT 20`
      );
    }

    const relMap = new Map();
    if (miId) {
      const sRes = await pool.query(
        `SELECT de_id, para_id, estado FROM solicitudes WHERE de_id = $1 OR para_id = $1`,
        [miId]
      );
      sRes.rows.forEach((s) => {
        const otroId = s.de_id === miId ? s.para_id : s.de_id;
        if (s.estado === 'aceptada') relMap.set(otroId, 'amigo');
        else if (s.de_id === miId) relMap.set(otroId, 'pendiente_enviada');
        else relMap.set(otroId, 'pendiente_recibida');
      });
    }

    const lista = uRes.rows
      .filter((u) => !miId || u.user_id !== miId)
      .map((u) => {
        const estadoRelacion = relMap.get(u.user_id) || 'ninguna';
        return {
          username: u.username,
          avatar: u.avatar,
          es_admin: Boolean(u.es_admin),
          es_moderador: Boolean(u.es_moderador),
          bio: u.cuenta_privada && estadoRelacion !== 'amigo' ? '' : u.bio,
          cuenta_privada: Boolean(u.cuenta_privada),
          estado_relacion: estadoRelacion,
          puede_agregar: !u.ocultar_mp && estadoRelacion === 'ninguna'
        };
      });

    res.json({ usuarios: lista });
  } catch (err) {
    console.error('Error al buscar usuarios:', err);
    res.status(500).json({ error: 'No se pudo buscar usuarios.' });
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
      return res.status(400).json({ error: 'El usuario debe tener entre 1 y 18 caracteres.' });
    }
    if (!esEmailValido(email)) {
      return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });
    }
    if (!/^\d{6}$/.test(codigo)) {
      return res.status(400).json({ error: 'Ingresa el código de verificación de 6 dígitos enviado a tu correo.' });
    }
    if (password.length < 1 || password.length > 18) {
      return res.status(400).json({ error: 'La contraseña debe tener entre 1 y 18 caracteres.' });
    }
    if (password !== passwordConfirm) {
      return res.status(400).json({ error: 'Las contraseñas no coinciden.' });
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
    const metaReq = extraerMetadatosReq(req);

    const ins = await pool.query(
      `INSERT INTO usuarios_registrados (username, username_lower, email, es_admin, es_moderador, password_hash, password_salt, user_id, creado_en, ultima_conexion, ultima_ip, ultimo_user_agent, total_inicios_sesion)
       VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $8, $9, $10, 1)
       RETURNING id, username, username_lower, email, es_admin, es_moderador, user_id, avatar, banner, bio, creado_en`,
      [username, username.toLowerCase(), email, esAdminNuevo, hash, salt, userId, creadoEn, metaReq.ip, metaReq.userAgent]
    );
    const usuario = ins.rows[0];

    await pool.query('DELETE FROM codigos_verificacion WHERE email_lower = $1', [emailLower]);

    const sessionToken = 'sess_' + crypto.randomBytes(24).toString('hex');
    await pool.query(
      'INSERT INTO sesiones_cuenta (token, usuario_id, creado_en, ip, user_agent) VALUES ($1, $2, $3, $4, $5)',
      [sessionToken, usuario.id, creadoEn, metaReq.ip, metaReq.userAgent]
    );
    await registrarAuditoria(req, { userId: usuario.user_id, username: usuario.username }, 'registro_cuenta', `email: ${email}`);

    res.status(201).json({
      sessionToken,
      cuenta: {
        username: usuario.username,
        userId: usuario.user_id,
        avatar: usuario.avatar,
        banner: usuario.banner,
        bio: usuario.bio,
        creadoEn: usuario.creado_en,
        esAdmin: esUsuarioAdmin(usuario),
        esModerador: Boolean(usuario.es_moderador)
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
    const ahoraIso = new Date().toISOString();
    const metaReq = extraerMetadatosReq(req);

    await pool.query(
      'INSERT INTO sesiones_cuenta (token, usuario_id, creado_en, ip, user_agent) VALUES ($1, $2, $3, $4, $5)',
      [sessionToken, usuario.id, ahoraIso, metaReq.ip, metaReq.userAgent]
    );
    await pool.query(
      `UPDATE usuarios_registrados
       SET ultima_conexion = $1, ultima_ip = $2, ultimo_user_agent = $3, total_inicios_sesion = COALESCE(total_inicios_sesion, 0) + 1
       WHERE id = $4`,
      [ahoraIso, metaReq.ip, metaReq.userAgent, usuario.id]
    );
    await registrarAuditoria(req, { userId: usuario.user_id, username: usuario.username }, 'inicio_sesion', `usuario @${usuario.username}`);

    res.json({
      sessionToken,
      cuenta: {
        username: usuario.username,
        userId: usuario.user_id,
        avatar: usuario.avatar,
        banner: usuario.banner,
        bio: usuario.bio,
        creadoEn: usuario.creado_en,
        esAdmin: esUsuarioAdmin(usuario),
        esModerador: Boolean(usuario.es_moderador)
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
          esAdmin: actor.esAdmin,
          esModerador: actor.esModerador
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
    const soyAdmin = Boolean(actor && actor.esCuenta && actor.esAdmin);
    const uname = String(req.params.username || '').trim().toLowerCase();

    const uRes = await pool.query(
      'SELECT username, username_lower, email, es_admin, es_moderador, user_id, avatar, banner, bio, creado_en FROM usuarios_registrados WHERE username_lower = $1',
      [uname]
    );
    const perfil = uRes.rows[0];
    if (!perfil) {
      return res.status(404).json({ error: 'El perfil solicitado no existe.' });
    }

    const [privRes, amigosSet, tabsRes, postsRes, respCountRes] = await Promise.all([
      pool.query('SELECT ocultar_mp, cuenta_privada FROM usuarios_privacidad WHERE user_id = $1', [perfil.user_id]),
      obtenerSetAmigos(miId),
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
    const cuentaPrivada = privRes.rows[0] ? Boolean(privRes.rows[0].cuenta_privada) : false;
    const esMio = Boolean(miId && perfil.user_id === miId);
    const esAmigo = amigosSet.has(perfil.user_id);
    const puedeVerContenido = esMio || soyAdmin || !cuentaPrivada || esAmigo;

    res.json({
      perfil: {
        username: perfil.username,
        avatar: perfil.avatar,
        banner: puedeVerContenido ? perfil.banner : null,
        bio: puedeVerContenido ? perfil.bio : '',
        creadoEn: perfil.creado_en,
        es_admin: esUsuarioAdmin(perfil),
        es_moderador: Boolean(perfil.es_moderador),
        es_mio: esMio,
        es_amigo: esAmigo,
        cuenta_privada: cuentaPrivada,
        contenido_oculto: !puedeVerContenido,
        permite_mp: Boolean(!ocultarMp && !esMio && !esAmigo),
        stats: {
          tableros: puedeVerContenido ? tabsRes.rows.length : 0,
          posts: puedeVerContenido ? postsRes.rows.length : 0,
          respuestas: puedeVerContenido ? (respCountRes.rows[0] ? respCountRes.rows[0].total : 0) : 0
        }
      },
      tableros: puedeVerContenido ? tabsRes.rows : [],
      posts: puedeVerContenido ? postsRes.rows : []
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

    const actualRes = await pool.query(
      'SELECT ocultar_mp, cuenta_privada FROM usuarios_privacidad WHERE user_id = $1',
      [actor.userId]
    );
    const actual = actualRes.rows[0] || { ocultar_mp: false, cuenta_privada: false };

    const ocultarSolicitudes = req.body.ocultarSolicitudes !== undefined
      ? Boolean(req.body.ocultarSolicitudes)
      : (req.body.ocultar !== undefined ? Boolean(req.body.ocultar) : Boolean(actual.ocultar_mp));

    const cuentaPrivada = req.body.cuentaPrivada !== undefined
      ? Boolean(req.body.cuentaPrivada)
      : Boolean(actual.cuenta_privada);

    await pool.query(
      `INSERT INTO usuarios_privacidad (user_id, ocultar_mp, cuenta_privada)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET ocultar_mp = $2, cuenta_privada = $3`,
      [actor.userId, ocultarSolicitudes, cuentaPrivada]
    );
    res.json({ ok: true, ocultar_solicitudes: ocultarSolicitudes, cuenta_privada: cuentaPrivada });
  } catch (err) {
    console.error('Error en privacidad:', err);
    res.status(500).json({ error: 'No se pudo actualizar la privacidad.' });
  }
});

// 7. Obtener datos públicos del foro (respetando cuentas privadas solo para amigos)
app.get('/api/datos', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    const miId = actor ? actor.userId : null;
    const soyAdmin = Boolean(actor && actor.esCuenta && actor.esAdmin);
    const [privRes, amigosSet, usersRes, tabRes, postRes, respRes, entRes] = await Promise.all([
      pool.query('SELECT user_id, ocultar_mp, cuenta_privada FROM usuarios_privacidad'),
      obtenerSetAmigos(miId),
      pool.query('SELECT username_lower, avatar FROM usuarios_registrados'),
      pool.query('SELECT no, titulo, descripcion, nombre, autor_id, autor_username, thumb, fecha FROM tableros ORDER BY no DESC'),
      pool.query('SELECT no, tablero, tipo, permite_comentarios, titulo, contenido, nombre, autor_id, autor_username, thumb, fecha, bump FROM posts ORDER BY bump DESC'),
      pool.query('SELECT no, post_no, nombre, autor_id, autor_username, contenido, imagen, fecha, padre FROM respuestas ORDER BY no ASC'),
      pool.query('SELECT no, post_no, contenido, imagen, fecha FROM bitacora_entregas ORDER BY no ASC')
    ]);

    const ocultarMap = {};
    const privadaMap = {};
    privRes.rows.forEach((u) => {
      if (u.ocultar_mp) ocultarMap[u.user_id] = true;
      if (u.cuenta_privada) privadaMap[u.user_id] = true;
    });

    function puedeVerDe(autorId) {
      if (!privadaMap[autorId]) return true;
      if (soyAdmin) return true;
      if (miId && autorId === miId) return true;
      return amigosSet.has(autorId);
    }

    const avatarMap = {};
    usersRes.rows.forEach((u) => {
      if (u.avatar) avatarMap[u.username_lower] = u.avatar;
    });

    const postsVisiblesSet = new Set();
    postRes.rows.forEach((p) => {
      if (puedeVerDe(p.autor_id)) postsVisiblesSet.add(p.no);
    });

    const mapaEntregas = {};
    entRes.rows.forEach((e) => {
      if (!postsVisiblesSet.has(e.post_no)) return;
      if (!mapaEntregas[e.post_no]) mapaEntregas[e.post_no] = [];
      mapaEntregas[e.post_no].push({
        no: e.no,
        contenido: e.contenido,
        imagen: e.imagen,
        fecha: e.fecha
      });
    });

    const mapaRespuestas = {};
    respRes.rows.forEach((r) => {
      if (!postsVisiblesSet.has(r.post_no)) return;
      if (!puedeVerDe(r.autor_id)) return;
      if (!mapaRespuestas[r.post_no]) mapaRespuestas[r.post_no] = [];
      const esMio = Boolean(miId && r.autor_id === miId);
      const esAmigo = amigosSet.has(r.autor_id);
      const permiteAmistad = Boolean(!ocultarMap[r.autor_id] && !esMio && !esAmigo);
      const uname = r.autor_username || null;
      mapaRespuestas[r.post_no].push({
        no: r.no,
        nombre: uname || r.nombre,
        autor_username: uname,
        autor_avatar: uname ? (avatarMap[uname.toLowerCase()] || null) : null,
        es_mio: esMio,
        es_amigo: esAmigo,
        permite_mp: permiteAmistad,
        contenido: r.contenido,
        imagen: r.imagen,
        fecha: r.fecha,
        padre: r.padre
      });
    });

    const tablerosSeguros = tabRes.rows.map((t) => {
      const uname = t.autor_username || null;
      const esMio = Boolean(miId && t.autor_id === miId);
      const esAmigo = amigosSet.has(t.autor_id);
      return {
        no: t.no,
        titulo: t.titulo,
        descripcion: t.descripcion,
        nombre: uname || t.nombre,
        autor_username: uname,
        autor_avatar: uname ? (avatarMap[uname.toLowerCase()] || null) : null,
        es_mio: esMio,
        es_amigo: esAmigo,
        permite_mp: Boolean(!ocultarMap[t.autor_id] && !esMio && !esAmigo),
        thumb: t.thumb,
        fecha: t.fecha
      };
    });

    const postsCompletos = postRes.rows
      .filter((p) => postsVisiblesSet.has(p.no))
      .map((p) => {
        const uname = p.autor_username || null;
        const esMio = Boolean(miId && p.autor_id === miId);
        const esAmigo = amigosSet.has(p.autor_id);
        return {
          no: p.no,
          tablero: p.tablero,
          tipo: p.tipo || 'post',
          permite_comentarios: p.permite_comentarios !== false,
          titulo: p.titulo,
          contenido: p.contenido,
          nombre: uname || p.nombre,
          autor_username: uname,
          autor_avatar: uname ? (avatarMap[uname.toLowerCase()] || null) : null,
          es_mio: esMio,
          es_amigo: esAmigo,
          permite_mp: Boolean(!ocultarMap[p.autor_id] && !esMio && !esAmigo),
          thumb: p.thumb,
          fecha: p.fecha,
          bump: p.bump,
          entregas: mapaEntregas[p.no] || [],
          respuestas: mapaRespuestas[p.no] || []
        };
      });

    res.json({ tableros: tablerosSeguros, posts: postsCompletos });
  } catch (err) {
    console.error('Error al obtener datos:', err);
    res.status(500).json({ error: 'No se pudieron cargar los datos del foro.' });
  }
});

// Crear tablero (solo administradores y moderadores)
app.post('/api/tableros', limitadorPublicar, upload.single('thumbnail'), async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!esStaff(actor)) {
      return res.status(403).json({ error: 'Solo los administradores y moderadores pueden crear tableros.' });
    }

    const titulo = (req.body.titulo || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const descripcion = (req.body.contenido || '').trim().slice(0, 2000);
    const nombre = actor.username;

    if (!titulo || !descripcion) {
      return res.status(400).json({ error: 'El nombre y la descripción del tablero son obligatorios.' });
    }

    const duplicado = await pool.query('SELECT no FROM tableros WHERE LOWER(titulo) = LOWER($1)', [titulo]);
    if (duplicado.rows.length > 0) {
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
    await registrarAuditoria(req, actor, 'crear_tablero', `tablero #${no}: ${titulo}`);

    res.status(201).json({
      no,
      titulo,
      descripcion,
      nombre,
      autor_username: actor.username,
      autor_avatar: actor.avatar,
      es_mio: true,
      es_amigo: false,
      permite_mp: false,
      thumb: imgCheck.dataUrl,
      fecha
    });
  } catch (err) {
    console.error('Error al crear tablero:', err);
    res.status(500).json({ error: 'No se pudo crear el tablero.' });
  }
});

// Borrar tablero (autor, moderador o administrador)
app.delete('/api/tableros/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de tablero inválido.' });

    const actor = await resolverActor(req);
    const tabRes = await pool.query('SELECT autor_token, autor_id FROM tableros WHERE no = $1', [no]);
    const tab = tabRes.rows[0];
    if (!tab) return res.status(404).json({ error: 'El tablero no existe.' });

    const esAutor = actor && (tab.autor_token === actor.authToken || tab.autor_id === actor.userId);
    if (!esAutor && !esStaff(actor)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este tablero.' });
    }

    await pool.query('DELETE FROM tableros WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al borrar tablero:', err);
    res.status(500).json({ error: 'Error al borrar el tablero.' });
  }
});

// Crear publicación o blog
app.post('/api/posts', limitadorPublicar, upload.single('thumbnail'), async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const tipo = req.body.tipo === 'bitacora' ? 'bitacora' : 'post';
    const permiteComentarios = tipo === 'bitacora'
      ? req.body.permite_comentarios === '1'
      : true;
    const titulo = (req.body.titulo || '').trim().slice(0, 100);
    const contenido = (req.body.contenido || '').trim().slice(0, 5000);
    const nombre = actor.esCuenta
      ? actor.username
      : ((req.body.nombre || '').trim().slice(0, 30) || 'anónimo');
    const tablero = (tipo === 'post' && req.body.tablero) ? parseInt(req.body.tablero, 10) : null;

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
      'INSERT INTO posts (no, tablero, tipo, permite_comentarios, titulo, contenido, nombre, autor_id, autor_token, autor_username, thumb, fecha, bump) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
      [no, tablero, tipo, permiteComentarios, titulo, contenido, nombre, actor.userId, actor.authToken, actor.username, imgCheck.dataUrl, fecha, fecha]
    );
    await registrarAuditoria(req, actor, tipo === 'bitacora' ? 'crear_blog' : 'crear_post', `no.${no}: ${titulo}`);

    res.status(201).json({
      no,
      tablero,
      tipo,
      permite_comentarios: permiteComentarios,
      titulo,
      contenido,
      nombre,
      autor_username: actor.username,
      autor_avatar: actor.avatar,
      es_mio: true,
      es_amigo: false,
      permite_mp: false,
      thumb: imgCheck.dataUrl,
      fecha,
      bump: fecha,
      entregas: [],
      respuestas: []
    });
  } catch (err) {
    console.error('Error al crear post/blog:', err);
    res.status(500).json({ error: 'No se pudo publicar.' });
  }
});

// Agregar nueva entrega/continuación a un blog (solo el autor)
app.post('/api/bitacoras/:no/entregas', limitadorPublicar, upload.single('imagen'), async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token de usuario inválido.' });

    const postNo = parseInt(req.params.no, 10);
    if (!postNo) return res.status(400).json({ error: 'Blog no válido.' });

    const contenido = (req.body.contenido || '').trim().slice(0, 5000);
    const imgCheck = archivoADataUrlSegura(req.file);
    if (imgCheck.error) return res.status(400).json({ error: imgCheck.error });

    if (!contenido && !imgCheck.dataUrl) {
      return res.status(400).json({ error: 'Escribe texto o adjunta una imagen para continuar el blog.' });
    }

    const postRes = await pool.query(
      'SELECT no, tipo, autor_id, autor_token FROM posts WHERE no = $1',
      [postNo]
    );
    const post = postRes.rows[0];
    if (!post || post.tipo !== 'bitacora') {
      return res.status(404).json({ error: 'El blog no existe.' });
    }

    const esAutor = post.autor_token === actor.authToken || post.autor_id === actor.userId;
    if (!esAutor) {
      return res.status(403).json({ error: 'Solo el autor original puede agregar continuaciones a este blog.' });
    }

    const no = await obtenerSiguienteNo();
    const fecha = new Date().toISOString();

    await pool.query(
      'INSERT INTO bitacora_entregas (no, post_no, contenido, imagen, fecha) VALUES ($1, $2, $3, $4, $5)',
      [no, postNo, contenido, imgCheck.dataUrl, fecha]
    );
    await pool.query('UPDATE posts SET bump = $1 WHERE no = $2', [fecha, postNo]);

    res.status(201).json({
      no,
      contenido,
      imagen: imgCheck.dataUrl,
      fecha
    });
  } catch (err) {
    console.error('Error al agregar entrega de blog:', err);
    res.status(500).json({ error: 'No se pudo agregar la continuación.' });
  }
});

// Borrar entrega de blog (autor, moderador o administrador)
app.delete('/api/bitacoras/entregas/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de entrega inválido.' });

    const actor = await resolverActor(req);
    const entRes = await pool.query(
      `SELECT e.no, p.autor_token, p.autor_id
       FROM bitacora_entregas e
       JOIN posts p ON p.no = e.post_no
       WHERE e.no = $1`,
      [no]
    );
    const ent = entRes.rows[0];
    if (!ent) return res.status(404).json({ error: 'La entrega no existe.' });

    const esAutor = actor && (ent.autor_token === actor.authToken || ent.autor_id === actor.userId);
    if (!esAutor && !esStaff(actor)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar esta entrega.' });
    }

    await pool.query('DELETE FROM bitacora_entregas WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al borrar entrega de blog:', err);
    res.status(500).json({ error: 'Error al borrar la entrega.' });
  }
});

// Activar o desactivar comentarios en un blog (solo autor, moderador o admin)
app.post('/api/bitacoras/:no/comentarios', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Blog no válido.' });

    const actor = await resolverActor(req);
    const postRes = await pool.query('SELECT tipo, autor_token, autor_id FROM posts WHERE no = $1', [no]);
    const post = postRes.rows[0];
    if (!post || post.tipo !== 'bitacora') {
      return res.status(404).json({ error: 'El blog no existe.' });
    }

    const esAutor = actor && (post.autor_token === actor.authToken || post.autor_id === actor.userId);
    if (!esAutor && !esStaff(actor)) {
      return res.status(403).json({ error: 'No tienes permiso para cambiar esta opción.' });
    }

    const permitir = Boolean(req.body.permitir);
    await pool.query('UPDATE posts SET permite_comentarios = $1 WHERE no = $2', [permitir, no]);
    res.json({ ok: true, permite_comentarios: permitir });
  } catch (err) {
    console.error('Error al cambiar permisos de comentarios:', err);
    res.status(500).json({ error: 'No se pudo actualizar la configuración.' });
  }
});

// Borrar publicación (autor, moderador o administrador)
app.delete('/api/posts/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de publicación inválido.' });

    const actor = await resolverActor(req);
    const postRes = await pool.query('SELECT autor_token, autor_id FROM posts WHERE no = $1', [no]);
    const post = postRes.rows[0];
    if (!post) return res.status(404).json({ error: 'La publicación no existe.' });

    const esAutor = actor && (post.autor_token === actor.authToken || post.autor_id === actor.userId);
    if (!esAutor && !esStaff(actor)) {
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

    const post = await pool.query('SELECT no, tipo, permite_comentarios FROM posts WHERE no = $1', [postNo]);
    if (post.rows.length === 0) return res.status(404).json({ error: 'El hilo no existe.' });
    if (post.rows[0].tipo === 'bitacora' && post.rows[0].permite_comentarios === false) {
      return res.status(403).json({ error: 'El autor desactivó los comentarios en este blog.' });
    }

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
    await registrarAuditoria(req, actor, 'comentar', `comentario no.${no} en hilo no.${postNo}`);

    res.status(201).json({
      no,
      nombre,
      autor_username: actor.username,
      autor_avatar: actor.avatar,
      es_mio: true,
      es_amigo: false,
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

// Borrar respuesta (autor, moderador o administrador)
app.delete('/api/respuestas/:no', async (req, res) => {
  try {
    const no = parseInt(req.params.no, 10);
    if (!no) return res.status(400).json({ error: 'Número de comentario inválido.' });

    const actor = await resolverActor(req);
    const respRes = await pool.query('SELECT autor_token, autor_id FROM respuestas WHERE no = $1', [no]);
    const resp = respRes.rows[0];
    if (!resp) return res.status(404).json({ error: 'El comentario no existe.' });

    const esAutor = actor && (resp.autor_token === actor.authToken || resp.autor_id === actor.userId);
    if (!esAutor && !esStaff(actor)) {
      return res.status(403).json({ error: 'No tienes permiso para borrar este comentario.' });
    }

    await pool.query('DELETE FROM respuestas WHERE no = $1', [no]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error al borrar respuesta:', err);
    res.status(500).json({ error: 'Error al borrar el comentario.' });
  }
});

// 8. Sistema de Solicitudes de Amistad y Chats
app.get('/api/mp/bandeja', async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

    const [privRes, pendRes, acepRes, usersRes] = await Promise.all([
      pool.query('SELECT ocultar_mp, cuenta_privada FROM usuarios_privacidad WHERE user_id = $1', [miId]),
      pool.query(
        `SELECT id, de_id, de_nombre, fecha FROM solicitudes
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
      ),
      pool.query('SELECT user_id, username, avatar FROM usuarios_registrados')
    ]);

    const userById = {};
    usersRes.rows.forEach((u) => {
      userById[u.user_id] = u;
    });

    const ocultarSolicitudes = privRes.rows[0] ? Boolean(privRes.rows[0].ocultar_mp) : false;
    const cuentaPrivada = privRes.rows[0] ? Boolean(privRes.rows[0].cuenta_privada) : false;

    const contactos = acepRes.rows.map((s) => {
      const otroId = s.de_id === miId ? s.para_id : s.de_id;
      const uOtro = userById[otroId];
      const etiqueta = uOtro
        ? `@${uOtro.username}`
        : (s.de_id === miId ? `amigo #${s.id}` : `${s.de_nombre} · #${s.id}`);
      return {
        otro_id: otroId,
        username: uOtro ? uOtro.username : null,
        avatar: uOtro ? uOtro.avatar : null,
        etiqueta,
        ultimo_msg_id: s.ultimo_msg_id || 0
      };
    });

    res.json({
      miId,
      ocultarSolicitudes,
      cuentaPrivada,
      cuenta: actor.esCuenta
        ? {
            username: actor.username,
            userId: actor.userId,
            avatar: actor.avatar,
            banner: actor.banner,
            bio: actor.bio,
            creadoEn: actor.creadoEn,
            esAdmin: actor.esAdmin,
            esModerador: actor.esModerador
          }
        : null,
      pendientes: pendRes.rows,
      contactos
    });
  } catch (err) {
    console.error('Error al cargar bandeja de amigos/chats:', err);
    res.status(500).json({ error: 'Error al cargar amigos y chats.' });
  }
});

app.post('/api/mp/solicitar', limitadorPublicar, async (req, res) => {
  try {
    const actor = await resolverActor(req);
    if (!actor) return res.status(401).json({ error: 'Token inválido.' });
    const miId = actor.userId;

    const tipo = req.body.tipo;
    const no = parseInt(req.body.no, 10);
    const usernameDestino = String(req.body.username || '').trim().toLowerCase().replace(/^@+/, '');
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
      return res.status(400).json({ error: 'No puedes enviarte una solicitud de amistad a ti mismo.' });
    }

    const privRes = await pool.query('SELECT ocultar_mp FROM usuarios_privacidad WHERE user_id = $1', [paraId]);
    if (privRes.rows[0] && privRes.rows[0].ocultar_mp) {
      return res.status(403).json({ error: 'Este usuario tiene las solicitudes de amistad desactivadas.' });
    }

    const exRes = await pool.query(
      `SELECT * FROM solicitudes
       WHERE (de_id = $1 AND para_id = $2) OR (de_id = $2 AND para_id = $1)`,
      [miId, paraId]
    );
    const existente = exRes.rows[0];

    if (existente) {
      if (existente.estado === 'aceptada') {
        return res.status(400).json({ error: 'Ya son amigos.' });
      }
      if (existente.de_id === paraId && existente.estado === 'pendiente') {
        await pool.query(`UPDATE solicitudes SET estado = 'aceptada' WHERE id = $1`, [existente.id]);
        return res.json({ ok: true, mensaje: '¡Solicitud de amistad mutua aceptada! Ya pueden chatear.' });
      }
      return res.status(400).json({ error: 'Ya enviaste una solicitud de amistad a este usuario.' });
    }

    const fecha = new Date().toISOString();
    await pool.query(
      `INSERT INTO solicitudes (de_id, de_nombre, para_id, estado, fecha) VALUES ($1, $2, $3, 'pendiente', $4)`,
      [miId, miNombre, paraId, fecha]
    );

    res.status(201).json({ ok: true, mensaje: 'Solicitud de amistad enviada.' });
  } catch (err) {
    console.error('Error al solicitar amistad:', err);
    res.status(500).json({ error: 'No se pudo enviar la solicitud de amistad.' });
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
      return res.status(400).json({ error: 'Amigo no válido.' });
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
    console.error('Error al eliminar amigo:', err);
    res.status(500).json({ error: 'No se pudo eliminar el amigo.' });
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
    console.error('Error al cargar chat:', err);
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
    if (conRes.rows.length === 0) return res.status(403).json({ error: 'Primero deben aceptar la solicitud de amistad.' });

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
    console.error('Error al enviar mensaje:', err);
    res.status(500).json({ error: 'No se pudo enviar el mensaje.' });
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
      console.log(`Servidor de Daithona v2.6 corriendo en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Error crítico al iniciar la base de datos:', err);
    process.exit(1);
  });
