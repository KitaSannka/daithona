/* =====================================================
   DAITHONA - app.js (v3.8 Completo y Corregido)
   - Tiempo de espera (AbortController) y botón de reintento
     para evitar pantallas cargando infinitamente
   - Carga paralela de sesión/amigos y publicaciones
   ===================================================== */
(function () {
  'use strict';

  var POR_PAGINA = 10;
  var MAX_TABLEROS = 15;
  var MAX_IMAGEN_BYTES = 5 * 1024 * 1024;
  var MAX_MP_CHARS = 500;
  var MESES = [
    'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'
  ];

  function obtenerTokenUsuario() {
    var t = localStorage.getItem('daithona_token');
    if (!t || t.length < 16) {
      t = 'tk_' + Date.now() + '_' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      localStorage.setItem('daithona_token', t);
    }
    return t;
  }

  var USER_TOKEN = obtenerTokenUsuario();
  var sessionToken = localStorage.getItem('daithona_session_token') || '';

  var hoy = new Date();
  var estado = {
    respondiendoA: null,
    orden: 'populares',
    fecha: null,
    texto: '',
    tipoBusqueda: 'posteos',
    busquedaEjecutada: false,
    pagina: 1,
    mes: hoy.getMonth(),
    anio: hoy.getFullYear(),
    cargando: true,
    errorCarga: false,
    miId: null,
    cuenta: null,
    verMiId: false,
    cuentaPrivada: false,
    chatActivo: null,
    chatTitulo: '',
    solicitudesPendientes: [],
    amigos: [],
    seguidoresSolo: [],
    siguiendoSolo: [],
    contactos: [],
    ultimoMsgGlobalVisto: Number(localStorage.getItem('daithona_last_mp_seen') || 0),
    usuariosBuscados: [],
    buscandoUsuarios: false,
    perfilData: null,
    perfilCargando: false,
    editandoPerfil: false,
    adminDbData: null,
    adminDbCargando: false,
    adminDbTab: 'usuarios',
    adminDbFiltro: ''
  };

  var ambitoPrevio;
  var hiloActual;
  var perfilActualUsuario = '';
  var datos = { posts: [], tableros: [] };
  var intervaloChat = null;
  var solicitudChatSeq = 0;
  var ultimoMsgIdChat = 0;
  var refrescandoChat = false;
  var enviandoMP = false;

  function soyAdmin() {
    return Boolean(estado.cuenta && estado.cuenta.esAdmin);
  }

  function soyModerador() {
    return Boolean(estado.cuenta && estado.cuenta.esModerador);
  }

  function soyStaff() {
    return soyAdmin() || soyModerador();
  }

  function esCuentaRegistrada() {
    return Boolean(estado.cuenta);
  }

  function headersAuth(extra) {
    var h = Object.assign({ 'x-user-token': USER_TOKEN }, extra || {});
    if (sessionToken) h['x-session-token'] = sessionToken;
    return h;
  }

  async function fetchConTimeout(url, opts, timeoutMs) {
    var ms = timeoutMs || 20000;
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, ms) : null;
    var opciones = Object.assign({}, opts || {});
    if (controller && !opciones.signal) opciones.signal = controller.signal;
    try {
      return await fetch(url, opciones);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ---------- Utilidades DOM y Fechas ---------- */
  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, props, hijos) {
    var e = document.createElement(tag);
    props = props || {};
    for (var k in props) {
      if (k === 'texto') e.textContent = props[k];
      else if (k === 'clase') e.className = props[k];
      else e.setAttribute(k, props[k]);
    }
    (hijos || []).forEach(function (h) {
      if (h !== null && h !== undefined && h !== '') {
        e.appendChild(typeof h === 'string' ? document.createTextNode(h) : h);
      }
    });
    return e;
  }

  function dosD(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function claveDe(d) {
    return d.getFullYear() + '-' + dosD(d.getMonth() + 1) + '-' + dosD(d.getDate());
  }

  function claveDia(iso) {
    return claveDe(new Date(iso));
  }

  function formatoHora(iso) {
    var d = new Date(iso);
    return dosD(d.getHours()) + ':' + dosD(d.getMinutes());
  }

  function formatoFechaCompleta(iso) {
    var d = new Date(iso);
    return dosD(d.getDate()) + '/' + dosD(d.getMonth() + 1) + '/' + d.getFullYear() +
           ' ' + dosD(d.getHours()) + ':' + dosD(d.getMinutes());
  }

  function mostrarAviso(contenedor, mensaje, esError) {
    if (!contenedor) return;
    var previo = contenedor.querySelector('.aviso-sistema');
    if (previo) previo.remove();
    var p = el('p', { clase: 'aviso-sistema', texto: mensaje, role: 'status' });
    p.style.padding = '7px 12px';
    p.style.margin = '8px 12px';
    p.style.borderRadius = '3px';
    p.style.fontSize = '11px';
    p.style.background = esError ? 'rgba(220, 242, 255, 0.96)' : 'rgba(244, 250, 255, 0.95)';
    p.style.border = esError ? '1px solid #4aa4f2' : '1px solid #7abdf2';
    p.style.color = esError ? '#1d6ec2' : '#2563a6';
    contenedor.prepend(p);
    setTimeout(function () {
      if (p.parentNode) p.remove();
    }, 5000);
  }

  /* ---------- Visor Lightbox de Imágenes ---------- */
  function abrirLightbox(src) {
    if (!src || !$('lightbox')) return;
    $('lightbox-img').src = src;
    $('lightbox').hidden = false;
  }

  function cerrarLightbox() {
    if (!$('lightbox')) return;
    $('lightbox').hidden = true;
    $('lightbox-img').src = '';
  }

  /* ---------- Búsqueda de entidades en memoria ---------- */
  function buscarPost(no) {
    return datos.posts.filter(function (p) { return p.no === no; })[0];
  }

  function buscarTablero(no) {
    return datos.tableros.filter(function (t) { return t.no === no; })[0];
  }

  function normalizar(txt) {
    return txt.trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function existeTablero(titulo) {
    var n = normalizar(titulo);
    return datos.tableros.some(function (t) { return normalizar(t.titulo) === n; });
  }

  function postsDe(tablero) {
    return datos.posts.filter(function (p) { return p.tablero === tablero; });
  }

  function actividad(t) {
    var n = 0;
    postsDe(t.no).forEach(function (p) { n += 1 + p.respuestas.length; });
    return n;
  }

  /* ---------- Comunicación con API ---------- */
  async function cargarDatosDesdeServidor(silencioso) {
    if (!silencioso) {
      estado.cargando = true;
      estado.errorCarga = false;
      render();
      cargarBandejaMP();
    }
    try {
      var res = await fetchConTimeout('/api/datos', { headers: headersAuth() }, 25000);
      if (!res.ok) throw new Error('Error al obtener datos');
      var json = await res.json();
      datos.tableros = json.tableros || [];
      datos.posts = json.posts || [];
      estado.errorCarga = false;
    } catch (e) {
      estado.errorCarga = true;
      if (!silencioso) {
        mostrarAviso(
          $('feed'),
          'no se pudo conectar con el servidor (puede estar iniciando). intenta de nuevo.',
          true
        );
      }
    } finally {
      estado.cargando = false;
      render();
    }
  }

  async function cargarBandejaMP() {
    try {
      var res = await fetchConTimeout('/api/mp/bandeja', { headers: headersAuth() }, 15000);
      if (!res.ok) return;
      var json = await res.json();
      estado.miId = json.miId;
      estado.cuenta = json.cuenta || null;
      estado.cuentaPrivada = Boolean(json.cuentaPrivada);
      estado.solicitudesPendientes = json.solicitudesPendientes || [];
      estado.amigos = json.amigos || json.contactos || [];
      estado.seguidoresSolo = json.seguidoresSolo || [];
      estado.siguiendoSolo = json.siguiendoSolo || [];
      estado.contactos = estado.amigos;

      var maxId = 0;
      estado.contactos.forEach(function (c) {
        if (c.ultimo_msg_id > maxId) maxId = c.ultimo_msg_id;
      });
      if (maxId > estado.ultimoMsgGlobalVisto) {
        estado.ultimoMsgGlobalVisto = maxId;
        localStorage.setItem('daithona_last_mp_seen', String(maxId));
      }

      if (!estado.cuenta && sessionToken) {
        sessionToken = '';
        localStorage.removeItem('daithona_session_token');
      }

      if (estado.chatActivo) {
        var sigueActivo = estado.contactos.some(function (c) { return c.otro_id === estado.chatActivo; });
        if (!sigueActivo) {
          cerrarChatMP();
        }
      }

      if ($('nav-admin-db')) {
        $('nav-admin-db').hidden = !soyAdmin();
      }
      if ($('tab-tipo-tablero')) {
        $('tab-tipo-tablero').hidden = !esCuentaRegistrada();
        if (!esCuentaRegistrada() && $('input-tipo') && $('input-tipo').value === 'tablero') {
          cambiarModoCreacion('post');
        }
      }
      actualizarCamposNombreCuenta();
      renderPanelUsuario(ruta());
      if (ruta().vista === 'amigos') {
        renderVistaAmigos();
      }
      if ($('nav-amigos')) {
        var avisos = estado.solicitudesPendientes.length + estado.seguidoresSolo.length;
        $('nav-amigos').textContent = avisos > 0 ? 'amigos (' + avisos + ')' : 'amigos';
      }
    } catch (e) {}
  }

  function actualizarCamposNombreCuenta() {
    var c = estado.cuenta;
    if ($('campo-nombre-crear')) {
      $('campo-nombre-crear').hidden = Boolean(c);
    }
    if ($('campo-nombre-responder')) {
      $('campo-nombre-responder').hidden = Boolean(c);
    }
  }

  /* ---------- Enrutamiento por Hash ---------- */
  function ruta() {
    var h = location.hash.replace('#', ''), m;
    if (h === 'amigos' || h === 'chats') {
      return { vista: 'amigos', tablero: null };
    }
    if (h === 'acceso') {
      return { vista: 'acceso', tablero: null };
    }
    if (h === 'admin-db') {
      return { vista: 'admin-db', tablero: null };
    }
    if (h.indexOf('perfil-') === 0) {
      var rawUname = h.slice(7);
      var uname = rawUname;
      try { uname = decodeURIComponent(rawUname); } catch (e) {}
      if (uname) return { vista: 'perfil', username: uname, tablero: null };
    }
    if ((m = /^hilo-(\d+)$/.exec(h))) {
      var p = buscarPost(+m[1]);
      if (p) return { vista: 'hilo', post: p, tablero: p.tablero };
    }
    if ((m = /^(?:tablero|tablon)-(\d+)$/.exec(h))) {
      var t = buscarTablero(+m[1]);
      if (t) return { vista: 'tablero', tableroObj: t, tablero: t.no };
    }
    return { vista: 'inicio', tablero: null };
  }

  function ir(hash) {
    if (location.hash.replace('#', '') === hash) render();
    else location.hash = hash;
  }

  function volverAlListado() {
    var r = ruta();
    if (r.vista === 'hilo') ir(r.tablero ? 'tablon-' + r.tablero : '');
    else if (r.vista === 'amigos' || r.vista === 'perfil' || r.vista === 'acceso' || r.vista === 'admin-db') ir('');
    else render();
  }

  function limpiarFiltros() {
    estado.fecha = null;
    estado.texto = '';
    estado.tipoBusqueda = 'posteos';
    estado.busquedaEjecutada = false;
    estado.pagina = 1;
    estado.usuariosBuscados = [];
    if ($('q')) $('q').value = '';
    if ($('btn-limpiar-q')) $('btn-limpiar-q').hidden = true;
    actualizarTabsBusqueda();
  }

  /* ---------- Abrir Chat con un Amigo desde cualquier lugar ---------- */
  function abrirChatConAmigo(otroId, etiqueta) {
    ir('amigos');
    setTimeout(function () {
      abrirChatMP(otroId, etiqueta);
      if ($('mp-chat-box')) {
        $('mp-chat-box').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }, 30);
  }

  /* ---------- Acciones de Borrado y Seguimiento ---------- */
  async function borrarItem(tipo, no, postPadreNo) {
    try {
      var url = tipo === 'tablero' ? '/api/tableros/' + no :
                tipo === 'post' ? '/api/posts/' + no :
                '/api/respuestas/' + no;
      var res = await fetch(url, { method: 'DELETE', headers: headersAuth() });
      var data = await res.json();
      if (!res.ok) {
        mostrarAviso($('centro'), data.error || 'no se pudo borrar.', true);
        return;
      }
      if (tipo === 'tablero') {
        datos.tableros = datos.tableros.filter(function (t) { return t.no !== no; });
        datos.posts = datos.posts.filter(function (p) { return p.tablero !== no; });
        ir('');
      } else if (tipo === 'post') {
        datos.posts = datos.posts.filter(function (p) { return p.no !== no; });
        volverAlListado();
      } else if (tipo === 'entrega') {
        var pb = buscarPost(postPadreNo);
        if (pb && pb.entregas) pb.entregas = pb.entregas.filter(function (en) { return en.no !== no; });
        render();
      } else {
        var p = buscarPost(postPadreNo);
        if (p) p.respuestas = p.respuestas.filter(function (r) { return r.no !== no; });
        render();
      }
    } catch (e) {
      mostrarAviso($('centro'), 'error de red al borrar.', true);
    }
  }

  async function borrarEntregaBitacora(no, postNo) {
    try {
      var res = await fetch('/api/bitacoras/entregas/' + no, { method: 'DELETE', headers: headersAuth() });
      var data = await res.json();
      if (!res.ok) {
        mostrarAviso($('centro'), data.error || 'no se pudo borrar la entrega.', true);
        return;
      }
      var p = buscarPost(postNo);
      if (p && p.entregas) p.entregas = p.entregas.filter(function (en) { return en.no !== no; });
      render();
    } catch (e) {
      mostrarAviso($('centro'), 'error de red al borrar.', true);
    }
  }

  async function toggleComentariosBitacora(postNo, permitir) {
    try {
      var res = await fetch('/api/bitacoras/' + postNo + '/comentarios', {
        method: 'POST',
        headers: headersAuth({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ permitir: permitir })
      });
      var data = await res.json();
      if (!res.ok) {
        mostrarAviso($('centro'), data.error || 'no se pudo cambiar la configuración.', true);
        return;
      }
      var p = buscarPost(postNo);
      if (p) p.permite_comentarios = permitir;
      render();
      mostrarAviso(
        $('centro'),
        permitir ? 'comentarios activados.' : 'comentarios desactivados.',
        false
      );
    } catch (e) {
      mostrarAviso($('centro'), 'error de red.', true);
    }
  }

  async function seguirUsuario(opts) {
    var miNombre = estado.cuenta
      ? '@' + estado.cuenta.username
      : (($('nombre') && $('nombre').value.trim()) ||
         ($('r-nombre') && $('r-nombre').value.trim()) || 'anónimo');
    try {
      var payload = Object.assign({ miNombre: miNombre }, opts || {});
      var res = await fetch('/api/seguimientos/seguir', {
        method: 'POST',
        headers: headersAuth({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      var data = await res.json();
      mostrarAviso($('centro'), data.mensaje || data.error, !res.ok);
      await cargarBandejaMP();
      await cargarDatosDesdeServidor(true);
      if (ruta().vista === 'perfil') {
        perfilActualUsuario = '';
        renderVistaPerfil(ruta().username);
      } else if (estado.busquedaEjecutada && estado.tipoBusqueda === 'usuarios') {
        buscarUsuariosEnServidor(estado.texto);
      }
    } catch (e) {
      mostrarAviso($('centro'), 'error al seguir al usuario.', true);
    }
  }

  async function responderSolicitudSeguimiento(solicitudId, accion) {
    try {
      var res = await fetch('/api/seguimientos/solicitudes/' + solicitudId + '/responder', {
        method: 'POST',
        headers: headersAuth({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ accion: accion })
      });
      var data = await res.json();
      mostrarAviso($('centro'), data.mensaje || data.error, !res.ok);
      await cargarBandejaMP();
      await cargarDatosDesdeServidor(true);
    } catch (e) {
      mostrarAviso($('centro'), 'error al procesar la solicitud.', true);
    }
  }

  async function dejarDeSeguirUsuario(otroId) {
    try {
      var res = await fetch('/api/seguimientos/' + otroId, {
        method: 'DELETE',
        headers: headersAuth()
      });
      var data = await res.json();
      mostrarAviso($('centro'), data.mensaje || data.error, !res.ok);
      if (estado.chatActivo === otroId) cerrarChatMP();
      await cargarBandejaMP();
      await cargarDatosDesdeServidor(true);
      if (ruta().vista === 'perfil') {
        perfilActualUsuario = '';
        renderVistaPerfil(ruta().username);
      } else if (estado.busquedaEjecutada && estado.tipoBusqueda === 'usuarios') {
        buscarUsuariosEnServidor(estado.texto);
      }
    } catch (e) {
      mostrarAviso($('centro'), 'error al dejar de seguir.', true);
    }
  }

  function crearBotonSeguirEnItem(item, tipoItem, noItem) {
    if (item.es_mio) return null;
    if (item.estado_relacion === 'amigo') {
      return el('a', { href: '#amigos', clase: 'btn-conectar', texto: 'amigos' });
    }
    if (item.estado_relacion === 'siguiendo') {
      return el('span', { clase: 'post-meta', texto: 'siguiendo' });
    }
    if (item.estado_relacion === 'pendiente') {
      return el('span', { clase: 'post-meta', texto: 'solicitud enviada' });
    }
    if (item.puede_seguir) {
      var textoBtn = item.estado_relacion === 'te_sigue' ? '+ seguir de vuelta' : '+ seguir';
      var btn = el('a', { href: '#', clase: 'btn-conectar', texto: textoBtn });
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        seguirUsuario({ tipo: tipoItem, no: noItem });
      });
      return btn;
    }
    return null;
  }

  function crearBotonBorrar(tipoItem, no, postPadreNo) {
    var btnDel = el('a', { href: '#', clase: 'btn-borrar', texto: 'borrar' });
    btnDel.addEventListener('click', function (e) {
      e.preventDefault();
      if (btnDel.dataset.confirmado === '1') {
        borrarItem(tipoItem, no, postPadreNo);
      } else {
        btnDel.dataset.confirmado = '1';
        btnDel.textContent = '¿confirmar borrado?';
        setTimeout(function () {
          if (btnDel.parentNode) {
            btnDel.dataset.confirmado = '';
            btnDel.textContent = 'borrar';
          }
        }, 3500);
      }
    });
    return btnDel;
  }

  /* ---------- Metadatos compactos ---------- */
  function meta(item, no) {
    var autorNodo;
    var hijosMeta = [];

    if (item.autor_username) {
      var avatarNodo;
      if (item.autor_avatar) {
        avatarNodo = el('img', {
          src: item.autor_avatar,
          alt: item.autor_username,
          clase: 'meta-avatar' + (item.sin_marco_avatar ? ' sin-marco' : '')
        });
      } else {
        avatarNodo = el('span', {
          clase: 'meta-avatar-fallback',
          texto: item.autor_username.slice(0, 1).toUpperCase()
        });
      }

      autorNodo = el('a', {
        href: '#perfil-' + encodeURIComponent(item.autor_username),
        clase: 'enlace-perfil-autor',
        title: 'Ver perfil de @' + item.autor_username
      }, [avatarNodo, el('strong', { texto: '@' + item.autor_username })]);

      hijosMeta.push(autorNodo);
    } else {
      hijosMeta.push(el('span', { clase: 'meta-avatar-fallback invitado', texto: '?' }));
      hijosMeta.push(el('strong', { texto: item.nombre }));
    }

    hijosMeta.push(' · ');
    hijosMeta.push(el('span', { texto: formatoHora(item.fecha), title: formatoFechaCompleta(item.fecha) }));
    hijosMeta.push(' · no.' + no);

    return el('p', { clase: 'post-meta post-meta-autor' }, hijosMeta);
  }

  /* ---------- Renderizado Principal ---------- */
  function render() {
    var r = ruta();
    if (r.tablero !== ambitoPrevio) {
      limpiarFiltros();
      ambitoPrevio = r.tablero;
    }
    var enAmigos = r.vista === 'amigos';
    var enPerfil = r.vista === 'perfil';
    var enAcceso = r.vista === 'acceso';
    var enAdminDb = r.vista === 'admin-db';
    var enHilo = r.vista === 'hilo';
    var enListado = !enAmigos && !enPerfil && !enAcceso && !enAdminDb && !enHilo;

    if ($('nav-amigos')) {
      var avisos = estado.solicitudesPendientes.length + estado.seguidoresSolo.length;
      $('nav-amigos').textContent = avisos > 0 ? 'amigos (' + avisos + ')' : 'amigos';
      $('nav-amigos').className = enAmigos ? 'activo' : '';
    }
    if ($('nav-admin-db')) {
      $('nav-admin-db').hidden = !soyAdmin();
      $('nav-admin-db').className = enAdminDb ? 'activo' : '';
    }
    if ($('tab-tipo-tablero')) {
      $('tab-tipo-tablero').hidden = !esCuentaRegistrada();
    }

    actualizarTabsBusqueda();
    renderTableros(r);
    renderCalendario(r);
    renderInfoTablero(r);
    renderPanelUsuario(r);
    actualizarCamposNombreCuenta();

    $('vista-amigos').hidden = !enAmigos;
    $('vista-perfil').hidden = !enPerfil;
    $('vista-acceso').hidden = !enAcceso;
    $('vista-admin-db').hidden = !enAdminDb;
    $('hilo').hidden = !enHilo;
    $('crear').hidden = !enListado;
    $('feed').hidden = !enListado;

    if (enAmigos) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
      renderVistaAmigos();
    } else if (enPerfil) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
      renderVistaPerfil(r.username);
    } else if (enAcceso) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
    } else if (enAdminDb) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
      renderVistaAdminDB();
    } else if (enHilo) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
      renderHilo(r);
    } else {
      renderFeed(r);
      renderFiltro();
    }
  }

  function actualizarTabsBusqueda() {
    var t = estado.tipoBusqueda;
    if ($('busq-tipo-posteos')) {
      $('busq-tipo-posteos').className = 'tab-busqueda' + (t === 'posteos' ? ' activo' : '');
      $('busq-tipo-posteos').setAttribute('aria-selected', String(t === 'posteos'));
    }
    if ($('busq-tipo-tablones')) {
      $('busq-tipo-tablones').className = 'tab-busqueda' + (t === 'tablones' ? ' activo' : '');
      $('busq-tipo-tablones').setAttribute('aria-selected', String(t === 'tablones'));
    }
    if ($('busq-tipo-usuarios')) {
      $('busq-tipo-usuarios').className = 'tab-busqueda' + (t === 'usuarios' ? ' activo' : '');
      $('busq-tipo-usuarios').setAttribute('aria-selected', String(t === 'usuarios'));
    }
    if ($('q')) {
      $('q').placeholder = t === 'usuarios'
        ? 'buscar @usuario...'
        : t === 'tablones'
          ? 'nombre del tablón...'
          : 'título, texto o autor...';
    }
  }

  function renderPanelUsuario(r) {
    r = r || ruta();

    var boxCuenta = $('sesion-cuenta-box');
    if (boxCuenta) {
      boxCuenta.innerHTML = '';
      if (estado.cuenta) {
        var c = estado.cuenta;
        var cab = el('div', { clase: 'sesion-cuenta-info' });
        if (c.avatar) {
          cab.appendChild(el('img', {
            src: c.avatar,
            alt: c.username,
            clase: 'sesion-avatar' + (c.sinMarcoAvatar ? ' sin-marco' : '')
          }));
        } else {
          cab.appendChild(el('span', { clase: 'sesion-avatar-fallback', texto: c.username.slice(0, 1).toUpperCase() }));
        }
        var rolTexto = c.esAdmin
          ? 'administrador'
          : c.esModerador
            ? 'moderador'
            : 'verificado';
        var datosU = el('div', { clase: 'sesion-cuenta-textos' }, [
          el('a', { href: '#perfil-' + encodeURIComponent(c.username), clase: 'sesion-username', texto: '@' + c.username }),
          el('span', { clase: 'sesion-rol-badge', texto: rolTexto })
        ]);
        cab.appendChild(datosU);
        boxCuenta.appendChild(cab);

        var btnPerfil = el('a', { href: '#perfil-' + encodeURIComponent(c.username), texto: 'mi perfil' });
        var btnSalir = el('a', { href: '#', clase: 'btn-borrar', texto: 'cerrar sesión' });
        btnSalir.addEventListener('click', async function (e) {
          e.preventDefault();
          await fetch('/api/auth/logout', { method: 'POST', headers: headersAuth() }).catch(function () {});
          sessionToken = '';
          localStorage.removeItem('daithona_session_token');
          estado.cuenta = null;
          estado.adminDbData = null;
          estado.editandoPerfil = false;
          cerrarChatMP();
          await cargarDatosDesdeServidor(false);
          if (ruta().vista === 'admin-db') ir('');
        });

        boxCuenta.appendChild(el('div', { clase: 'sesion-cuenta-acciones' }, [btnPerfil, btnSalir]));
      } else {
        boxCuenta.appendChild(el('div', { clase: 'sesion-invitado-info' }, [
          el('span', { texto: 'modo: ' }),
          el('strong', { texto: 'invitado' })
        ]));
        boxCuenta.appendChild(el('div', { clase: 'sesion-cuenta-acciones' }, [
          el('a', { href: '#acceso', class: 'btn-sesion-cuenta', texto: 'entrar / crear cuenta' })
        ]));
      }
    }

    if ($('mi-id-texto')) {
      if (!estado.miId) $('mi-id-texto').textContent = '•••••';
      else $('mi-id-texto').textContent = estado.verMiId ? '#' + estado.miId : '•••••';
    }
    if ($('toggle-ver-id')) {
      $('toggle-ver-id').textContent = estado.verMiId ? 'ocultar' : 'ver';
    }

    if ($('fila-cuenta-privada')) {
      $('fila-cuenta-privada').hidden = !Boolean(estado.cuenta);
      if ($('estado-privada-texto') && $('toggle-cuenta-privada')) {
        $('estado-privada-texto').textContent = estado.cuentaPrivada
          ? 'cuenta: privada'
          : 'cuenta: pública';
        $('toggle-cuenta-privada').textContent = estado.cuentaPrivada ? 'hacer pública' : 'hacer privada';
      }
    }

    if ($('nav-admin-db')) {
      $('nav-admin-db').hidden = !soyAdmin();
    }
  }

  /* ---------- Búsqueda de Usuarios en Servidor ---------- */
  async function buscarUsuariosEnServidor(query) {
    estado.buscandoUsuarios = true;
    if (ruta().vista === 'inicio' || ruta().vista === 'tablero') {
      renderFeed(ruta());
    }
    try {
      var res = await fetchConTimeout('/api/usuarios/buscar?q=' + encodeURIComponent(query || ''), {
        headers: headersAuth()
      }, 15000);
      var data = await res.json();
      estado.usuariosBuscados = res.ok ? (data.usuarios || []) : [];
    } catch (e) {
      estado.usuariosBuscados = [];
    } finally {
      estado.buscandoUsuarios = false;
      if (ruta().vista === 'inicio' || ruta().vista === 'tablero') {
        renderFeed(ruta());
      }
    }
  }

  function renderTarjetaUsuarioBuscado(u) {
    var av = u.avatar
      ? el('img', {
          src: u.avatar,
          alt: u.username,
          clase: 'sesion-avatar' + (u.sin_marco_avatar ? ' sin-marco' : '')
        })
      : el('span', { clase: 'sesion-avatar-fallback', texto: u.username.slice(0, 1).toUpperCase() });

    var nombreLinea = [
      el('a', {
        href: '#perfil-' + encodeURIComponent(u.username),
        clase: 'sesion-username',
        texto: '@' + u.username
      })
    ];
    if (u.es_admin) {
      nombreLinea.push(el('span', { clase: 'badge-cuenta', texto: 'admin' }));
    } else if (u.es_moderador) {
      nombreLinea.push(el('span', { clase: 'badge-cuenta', texto: 'moderador' }));
    }
    if (u.cuenta_privada) {
      nombreLinea.push(el('span', { clase: 'post-meta', texto: ' · privada' }));
    }

    var info = el('div', { clase: 'usuario-card-info' }, [
      el('div', {}, nombreLinea),
      u.bio ? el('p', { clase: 'usuario-card-bio', texto: u.bio }) : null
    ]);

    var accionEl;
    if (u.estado_relacion === 'amigo') {
      var btnChat = el('a', { href: '#', clase: 'btn-conectar', texto: 'chatear' });
      btnChat.addEventListener('click', function (e) {
        e.preventDefault();
        abrirChatConAmigo(u.user_id, '@' + u.username);
      });
      var btnUnf = el('a', { href: '#', clase: 'btn-borrar', texto: 'dejar de seguir' });
      btnUnf.addEventListener('click', function (e) {
        e.preventDefault();
        dejarDeSeguirUsuario(u.user_id);
      });
      accionEl = el('div', { clase: 'post-pie-acciones' }, [btnChat, btnUnf]);
    } else if (u.estado_relacion === 'siguiendo') {
      var btnUnf2 = el('a', { href: '#', clase: 'btn-borrar', texto: 'dejar de seguir' });
      btnUnf2.addEventListener('click', function (e) {
        e.preventDefault();
        dejarDeSeguirUsuario(u.user_id);
      });
      accionEl = btnUnf2;
    } else if (u.estado_relacion === 'pendiente') {
      var btnCancel = el('a', { href: '#', clase: 'btn-borrar', texto: 'cancelar solicitud' });
      btnCancel.addEventListener('click', function (e) {
        e.preventDefault();
        dejarDeSeguirUsuario(u.user_id);
      });
      accionEl = el('div', { clase: 'post-pie-acciones' }, [
        el('span', { clase: 'post-meta', texto: 'pendiente' }),
        btnCancel
      ]);
    } else if (u.estado_relacion === 'te_sigue') {
      var btnBack = el('a', { href: '#', clase: 'btn-conectar', texto: '+ seguir de vuelta' });
      btnBack.addEventListener('click', function (e) {
        e.preventDefault();
        seguirUsuario({ tipo: 'perfil', username: u.username, userId: u.user_id });
      });
      accionEl = btnBack;
    } else if (u.puede_seguir) {
      var btnFollow = el('a', {
        href: '#',
        clase: 'btn-conectar',
        texto: u.cuenta_privada ? '+ solicitar seguir' : '+ seguir'
      });
      btnFollow.addEventListener('click', function (e) {
        e.preventDefault();
        seguirUsuario({ tipo: 'perfil', username: u.username, userId: u.user_id });
      });
      accionEl = btnFollow;
    } else {
      accionEl = el('span', { clase: 'post-meta', texto: 'cuenta privada' });
    }

    return el('div', { clase: 'usuario-card-item' }, [
      el('div', { clase: 'usuario-card-izq' }, [av, info]),
      accionEl
    ]);
  }

  /* ---------- Vista de Amigos, Solicitudes de Seguimiento y Chat Integrado (#amigos) ---------- */
  function renderVistaAmigos() {
    var solBox = $('caja-solicitudes-seguimiento');
    var solDiv = $('lista-solicitudes-seguimiento');
    var amigosDiv = $('lista-mis-amigos');
    var segVueltaBox = $('caja-seguidores-pendientes');
    var segVueltaDiv = $('lista-seguidores-vuelta');
    var siguiendoBox = $('caja-siguiendo');
    var siguiendoDiv = $('lista-siguiendo');
    if (!amigosDiv) return;

    if (solBox && solDiv) {
      solDiv.innerHTML = '';
      solBox.hidden = estado.solicitudesPendientes.length === 0;
      estado.solicitudesPendientes.forEach(function (s) {
        var av = s.avatar
          ? el('img', {
              src: s.avatar,
              alt: s.etiqueta,
              clase: 'sesion-avatar' + (s.sin_marco_avatar ? ' sin-marco' : '')
            })
          : el('span', { clase: 'sesion-avatar-fallback', texto: (s.username || s.etiqueta).slice(0, 1).toUpperCase() });

        var nombreNodo = s.username
          ? el('a', { href: '#perfil-' + encodeURIComponent(s.username), clase: 'sesion-username', texto: '@' + s.username })
          : el('strong', { texto: s.etiqueta });

        var info = el('div', { clase: 'usuario-card-info' }, [
          el('div', {}, [nombreNodo]),
          s.bio ? el('p', { clase: 'usuario-card-bio', texto: s.bio }) : null
        ]);

        var btnAceptar = el('a', { href: '#', clase: 'btn-conectar', texto: 'aceptar' });
        btnAceptar.addEventListener('click', function (e) {
          e.preventDefault();
          responderSolicitudSeguimiento(s.id, 'aceptar');
        });

        var btnRechazar = el('a', { href: '#', clase: 'btn-borrar', texto: 'rechazar' });
        btnRechazar.addEventListener('click', function (e) {
          e.preventDefault();
          responderSolicitudSeguimiento(s.id, 'rechazar');
        });

        solDiv.appendChild(el('div', { clase: 'usuario-card-item' }, [
          el('div', { clase: 'usuario-card-izq' }, [av, info]),
          el('div', { clase: 'post-pie-acciones' }, [btnAceptar, btnRechazar])
        ]));
      });
    }

    amigosDiv.innerHTML = '';
    if (!estado.amigos.length) {
      amigosDiv.appendChild(el('p', {
        clase: 'vacio',
        texto: 'aún no tienes amigos.'
      }));
    } else {
      estado.amigos.forEach(function (a) {
        var esChatAbierto = estado.chatActivo === a.otro_id;
        var av = a.avatar
          ? el('img', {
              src: a.avatar,
              alt: a.etiqueta,
              clase: 'sesion-avatar' + (a.sin_marco_avatar ? ' sin-marco' : '')
            })
          : el('span', { clase: 'sesion-avatar-fallback', texto: (a.username || a.etiqueta).slice(0, 1).toUpperCase() });

        var nombreNodo = a.username
          ? el('a', { href: '#perfil-' + encodeURIComponent(a.username), clase: 'sesion-username', texto: '@' + a.username })
          : el('strong', { texto: a.etiqueta });

        var info = el('div', { clase: 'usuario-card-info' }, [
          el('div', {}, [nombreNodo]),
          a.bio ? el('p', { clase: 'usuario-card-bio', texto: a.bio }) : null
        ]);

        var btnChat = el('a', {
          href: '#',
          clase: 'btn-conectar',
          texto: esChatAbierto ? 'chateando' : 'chatear'
        });
        btnChat.addEventListener('click', function (e) {
          e.preventDefault();
          abrirChatMP(a.otro_id, a.etiqueta);
          if ($('mp-chat-box')) {
            $('mp-chat-box').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        });

        var btnUnf = el('a', { href: '#', clase: 'btn-borrar', texto: 'dejar de seguir' });
        btnUnf.addEventListener('click', function (e) {
          e.preventDefault();
          dejarDeSeguirUsuario(a.otro_id);
        });

        amigosDiv.appendChild(el('div', { clase: 'usuario-card-item' + (esChatAbierto ? ' activo' : '') }, [
          el('div', { clase: 'usuario-card-izq' }, [av, info]),
          el('div', { clase: 'post-pie-acciones' }, [btnChat, btnUnf])
        ]));
      });
    }

    if (segVueltaBox && segVueltaDiv) {
      segVueltaDiv.innerHTML = '';
      segVueltaBox.hidden = estado.seguidoresSolo.length === 0;
      estado.seguidoresSolo.forEach(function (s) {
        var av = s.avatar
          ? el('img', {
              src: s.avatar,
              alt: s.etiqueta,
              clase: 'sesion-avatar' + (s.sin_marco_avatar ? ' sin-marco' : '')
            })
          : el('span', { clase: 'sesion-avatar-fallback', texto: (s.username || s.etiqueta).slice(0, 1).toUpperCase() });

        var nombreNodo = s.username
          ? el('a', { href: '#perfil-' + encodeURIComponent(s.username), clase: 'sesion-username', texto: '@' + s.username })
          : el('strong', { texto: s.etiqueta });

        var info = el('div', { clase: 'usuario-card-info' }, [
          el('div', {}, [nombreNodo]),
          s.bio ? el('p', { clase: 'usuario-card-bio', texto: s.bio }) : null
        ]);

        var btnSeguirVuelta = el('a', { href: '#', clase: 'btn-conectar', texto: '+ seguir de vuelta' });
        btnSeguirVuelta.addEventListener('click', function (e) {
          e.preventDefault();
          seguirUsuario({ userId: s.otro_id });
        });

        segVueltaDiv.appendChild(el('div', { clase: 'usuario-card-item' }, [
          el('div', { clase: 'usuario-card-izq' }, [av, info]),
          btnSeguirVuelta
        ]));
      });
    }

    if (siguiendoBox && siguiendoDiv) {
      siguiendoDiv.innerHTML = '';
      siguiendoBox.hidden = estado.siguiendoSolo.length === 0;
      estado.siguiendoSolo.forEach(function (s) {
        var av = s.avatar
          ? el('img', {
              src: s.avatar,
              alt: s.etiqueta,
              clase: 'sesion-avatar' + (s.sin_marco_avatar ? ' sin-marco' : '')
            })
          : el('span', { clase: 'sesion-avatar-fallback', texto: (s.username || s.etiqueta).slice(0, 1).toUpperCase() });

        var nombreNodo = s.username
          ? el('a', { href: '#perfil-' + encodeURIComponent(s.username), clase: 'sesion-username', texto: '@' + s.username })
          : el('strong', { texto: s.etiqueta });

        var cabLinea = [nombreNodo];
        if (s.pendiente) {
          cabLinea.push(el('span', { clase: 'post-meta', texto: ' · solicitud pendiente' }));
        }

        var info = el('div', { clase: 'usuario-card-info' }, [
          el('div', {}, cabLinea),
          s.bio ? el('p', { clase: 'usuario-card-bio', texto: s.bio }) : null
        ]);

        var btnDejar = el('a', {
          href: '#',
          clase: 'btn-borrar',
          texto: s.pendiente ? 'cancelar solicitud' : 'dejar de seguir'
        });
        btnDejar.addEventListener('click', function (e) {
          e.preventDefault();
          dejarDeSeguirUsuario(s.otro_id);
        });

        siguiendoDiv.appendChild(el('div', { clase: 'usuario-card-item' }, [
          el('div', { clase: 'usuario-card-izq' }, [av, info]),
          btnDejar
        ]));
      });
    }
  }

  /* ---------- Perfil Público y Edición de Perfil ---------- */
  async function cargarPerfilPublico(username) {
    estado.perfilCargando = true;
    estado.perfilData = null;
    renderVistaPerfil(username);
    try {
      var res = await fetchConTimeout('/api/perfiles/' + encodeURIComponent(username), { headers: headersAuth() }, 15000);
      var data = await res.json();
      if (!res.ok) {
        estado.perfilData = { error: data.error || 'no se encontró este perfil.' };
      } else {
        estado.perfilData = data;
      }
    } catch (e) {
      estado.perfilData = { error: 'error al cargar el perfil.' };
    } finally {
      estado.perfilCargando = false;
      if (ruta().vista === 'perfil') renderVistaPerfil(username);
    }
  }

  function renderVistaPerfil(username) {
    if (perfilActualUsuario.toLowerCase() !== username.toLowerCase()) {
      perfilActualUsuario = username;
      estado.editandoPerfil = false;
      cargarPerfilPublico(username);
      return;
    }

    $('perfil-ruta-etiqueta').textContent = '@' + username;
    var badgeEl = $('perfil-badge-estado');
    var bioEl = $('perfil-bio');
    var statsEl = $('perfil-stats');
    var accEl = $('perfil-acciones');
    var tabsBox = $('perfil-tableros-box');
    var postsDiv = $('perfil-lista-posts');

    if (estado.perfilCargando) {
      $('perfil-username').textContent = '@' + username;
      badgeEl.hidden = true;
      $('perfil-fecha-registro').textContent = 'cargando...';
      bioEl.textContent = '';
      bioEl.hidden = true;
      statsEl.innerHTML = '';
      accEl.innerHTML = '';
      tabsBox.hidden = true;
      postsDiv.innerHTML = '<p class="vacio">cargando...</p>';
      return;
    }

    if (!estado.perfilData || estado.perfilData.error) {
      $('perfil-username').textContent = '@' + username;
      badgeEl.hidden = true;
      $('perfil-fecha-registro').textContent = '';
      bioEl.textContent = (estado.perfilData && estado.perfilData.error) || 'perfil no encontrado.';
      bioEl.hidden = false;
      statsEl.innerHTML = '';
      accEl.innerHTML = '';
      tabsBox.hidden = true;
      postsDiv.innerHTML = '';
      $('perfil-editor-box').hidden = true;
      return;
    }

    var p = estado.perfilData.perfil;
    var tabs = estado.perfilData.tableros || [];
    var posts = estado.perfilData.posts || [];

    $('perfil-username').textContent = '@' + p.username;

    if (p.es_admin) {
      badgeEl.textContent = p.cuenta_privada ? 'administrador · privada' : 'administrador';
      badgeEl.hidden = false;
    } else if (p.es_moderador) {
      badgeEl.textContent = p.cuenta_privada ? 'moderador · privada' : 'moderador';
      badgeEl.hidden = false;
    } else if (p.cuenta_privada) {
      badgeEl.textContent = 'privada';
      badgeEl.hidden = false;
    } else {
      badgeEl.hidden = true;
    }

    $('perfil-fecha-registro').textContent = 'desde ' + formatoFechaCompleta(p.creadoEn);

    if (p.contenido_oculto) {
      bioEl.textContent = 'cuenta privada.';
      bioEl.hidden = false;
    } else if (p.bio) {
      bioEl.textContent = p.bio;
      bioEl.hidden = false;
    } else {
      bioEl.textContent = '';
      bioEl.hidden = true;
    }

    var bannerImg = $('perfil-banner-img');
    var bannerWrap = $('perfil-banner-wrap');
    if (p.banner) {
      bannerImg.src = p.banner;
      bannerImg.hidden = false;
      bannerWrap.classList.add('con-imagen');
      bannerImg.onclick = function () { abrirLightbox(p.banner); };
    } else {
      bannerImg.src = '';
      bannerImg.hidden = true;
      bannerWrap.classList.remove('con-imagen');
    }

    var avatarImg = $('perfil-avatar-img');
    var avatarFb = $('perfil-avatar-fallback');
    if (p.avatar) {
      avatarImg.src = p.avatar;
      avatarImg.className = p.sin_marco_avatar ? 'sin-marco' : '';
      avatarImg.hidden = false;
      avatarFb.hidden = true;
      avatarImg.onclick = function () { abrirLightbox(p.avatar); };
    } else {
      avatarImg.src = '';
      avatarImg.className = '';
      avatarImg.hidden = true;
      avatarFb.hidden = false;
      avatarFb.textContent = p.username.slice(0, 1).toUpperCase();
    }

    statsEl.innerHTML = '';
    var textoStats = (p.stats.seguidores || 0) + ' seguidores · ' + (p.stats.siguiendo || 0) + ' seguidos';
    if (!p.contenido_oculto) {
      textoStats += ' · ' + p.stats.posts + (p.stats.posts === 1 ? ' posteo' : ' posteos');
    }
    statsEl.appendChild(el('span', { texto: textoStats }));

    accEl.innerHTML = '';
    if (p.es_mio) {
      var btnEdit = el('a', {
        href: '#',
        texto: estado.editandoPerfil ? 'cerrar editor' : 'editar perfil'
      });
      btnEdit.addEventListener('click', function (e) {
        e.preventDefault();
        estado.editandoPerfil = !estado.editandoPerfil;
        if (estado.editandoPerfil) {
          $('edit-username').value = p.username || '';
          $('edit-bio').value = p.bio || '';
          $('edit-avatar').value = '';
          $('edit-banner').value = '';
          $('edit-sin-marco').checked = Boolean(p.sin_marco_avatar);
          $('edit-quitar-avatar').checked = false;
          $('edit-quitar-banner').checked = false;
        }
        renderVistaPerfil(username);
      });
      accEl.appendChild(btnEdit);
    } else if (p.estado_relacion === 'amigo') {
      var btnChatPerfil = el('a', { href: '#', clase: 'btn-conectar', texto: 'chatear' });
      btnChatPerfil.addEventListener('click', function (e) {
        e.preventDefault();
        abrirChatConAmigo(p.user_id, '@' + p.username);
      });
      accEl.appendChild(btnChatPerfil);
      var btnUnfAmigo = el('a', { href: '#', clase: 'btn-borrar', texto: 'dejar de seguir' });
      btnUnfAmigo.addEventListener('click', function (e) {
        e.preventDefault();
        dejarDeSeguirUsuario(p.user_id);
      });
      accEl.appendChild(btnUnfAmigo);
    } else if (p.estado_relacion === 'siguiendo') {
      var btnUnf = el('a', { href: '#', clase: 'btn-borrar', texto: 'dejar de seguir' });
      btnUnf.addEventListener('click', function (e) {
        e.preventDefault();
        dejarDeSeguirUsuario(p.user_id);
      });
      accEl.appendChild(btnUnf);
    } else if (p.estado_relacion === 'pendiente') {
      accEl.appendChild(el('span', { clase: 'post-meta', texto: 'solicitud pendiente' }));
      var btnCancelSol = el('a', { href: '#', clase: 'btn-borrar', texto: 'cancelar solicitud' });
      btnCancelSol.addEventListener('click', function (e) {
        e.preventDefault();
        dejarDeSeguirUsuario(p.user_id);
      });
      accEl.appendChild(btnCancelSol);
    } else if (p.puede_seguir) {
      var lblSeg = p.estado_relacion === 'te_sigue'
        ? '+ seguir de vuelta'
        : p.cuenta_privada
          ? '+ solicitar seguir'
          : '+ seguir';
      var btnSeg = el('a', { href: '#', clase: 'btn-conectar', texto: lblSeg });
      btnSeg.addEventListener('click', function (e) {
        e.preventDefault();
        seguirUsuario({ tipo: 'perfil', username: p.username, userId: p.user_id });
      });
      accEl.appendChild(btnSeg);
    }

    $('perfil-editor-box').hidden = !(p.es_mio && estado.editandoPerfil);

    var tabsList = $('perfil-lista-tableros');
    tabsList.innerHTML = '';
    tabsBox.hidden = tabs.length === 0;
    tabs.forEach(function (t) {
      tabsList.appendChild(el('div', { clase: 'tablero-resultado' }, [
        el('a', { href: '#tablon-' + t.no, texto: t.titulo }),
        el('span', { clase: 'post-meta', texto: ' · ' + formatoHora(t.fecha) }),
        el('p', { clase: 'contenido', texto: t.descripcion })
      ]));
    });

    $('perfil-posts-titulo').textContent = p.contenido_oculto
      ? 'posteos (privado)'
      : 'posteos (' + posts.length + ')';
    postsDiv.innerHTML = '';
    if (p.contenido_oculto) {
      postsDiv.appendChild(el('p', { clase: 'vacio', texto: 'solo seguidores aceptados.' }));
    } else if (!posts.length) {
      postsDiv.appendChild(el('p', { clase: 'vacio', texto: 'sin posteos.' }));
    } else {
      posts.forEach(function (post, idx) {
        if (idx > 0) postsDiv.appendChild(el('hr'));
        var resumen = post.contenido.length > 220 ? post.contenido.slice(0, 220) + '…' : post.contenido;
        var art = el('article', { clase: 'post' });
        if (post.thumb) {
          art.appendChild(el('a', { href: '#hilo-' + post.no, clase: 'post-thumb' }, [
            el('img', { src: post.thumb, alt: post.titulo, loading: 'lazy' })
          ]));
        }
        var cab = [el('h3', {}, [el('a', { href: '#hilo-' + post.no, texto: post.titulo })])];
        if (post.tablero) {
          var tObj = buscarTablero(post.tablero);
          if (tObj) {
            cab.push(el('a', { href: '#tablon-' + tObj.no, clase: 'badge-tablero', texto: tObj.titulo }));
          }
        }
        art.appendChild(el('div', { clase: 'post-info' }, [
          el('div', { clase: 'post-cabecera-titulo' }, cab),
          el('p', {
            clase: 'post-meta',
            texto: formatoHora(post.fecha) + ' · no.' + post.no + ' · ' +
                   post.total_respuestas + (post.total_respuestas === 1 ? ' respuesta' : ' respuestas')
          }),
          el('p', { clase: 'contenido', texto: resumen }),
          el('p', { clase: 'post-pie-acciones' }, [
            el('a', { href: '#hilo-' + post.no, texto: 'abrir hilo' })
          ])
        ]));
        postsDiv.appendChild(art);
      });
    }
  }

  /* ---------- Chat Privado dentro de Amigos ---------- */
  function limpiarImagenMP() {
    if ($('mp-imagen')) $('mp-imagen').value = '';
    if ($('mp-preview-box')) $('mp-preview-box').hidden = true;
    if ($('mp-preview-thumb')) $('mp-preview-thumb').src = '';
    if ($('mp-preview-nombre')) $('mp-preview-nombre').textContent = '';
  }

  function actualizarContadorMP() {
    var inp = $('mp-input');
    var cnt = $('mp-contador');
    if (!inp || !cnt) return;
    var len = inp.value.length;
    cnt.textContent = len + ' / ' + MAX_MP_CHARS;
    cnt.className = len >= MAX_MP_CHARS ? 'limite' : '';
  }

  function cerrarChatMP() {
    solicitudChatSeq++;
    estado.chatActivo = null;
    estado.chatTitulo = '';
    ultimoMsgIdChat = 0;
    refrescandoChat = false;
    if (intervaloChat) {
      clearInterval(intervaloChat);
      intervaloChat = null;
    }
    if ($('mp-chat-box')) $('mp-chat-box').hidden = true;
    limpiarImagenMP();
    if (ruta().vista === 'amigos') renderVistaAmigos();
  }

  async function abrirChatMP(otroId, etiqueta) {
    solicitudChatSeq++;
    estado.chatActivo = otroId;
    estado.chatTitulo = etiqueta;
    ultimoMsgIdChat = 0;
    refrescandoChat = false;

    $('mp-chat-box').hidden = false;
    $('mp-chat-titulo').textContent = 'chat · ' + etiqueta;
    $('mp-chat-mensajes').innerHTML = '<p class="vacio">cargando mensajes...</p>';
    $('mp-input').value = '';
    actualizarContadorMP();
    limpiarImagenMP();
    if (ruta().vista === 'amigos') renderVistaAmigos();

    await refrescarMensajesChat(true);

    if (intervaloChat) clearInterval(intervaloChat);
    intervaloChat = setInterval(function () {
      if (estado.chatActivo && ruta().vista === 'amigos') {
        refrescarMensajesChat(false);
      }
    }, 3500);
  }

  function crearNodoMensajeMP(m) {
    var hijos = [
      el('span', {
        clase: 'mp-msg-autor',
        texto: (m.es_mio ? 'tú' : 'amigo') + ' · ' + formatoHora(m.fecha)
      })
    ];
    if (m.contenido) {
      hijos.push(document.createTextNode(m.contenido));
    }
    if (m.imagen) {
      var img = el('img', { src: m.imagen, alt: 'imagen adjunta', class: 'mp-msg-img' });
      img.addEventListener('click', function () {
        abrirLightbox(m.imagen);
      });
      hijos.push(img);
    }
    return el('div', { clase: 'mp-msg ' + (m.es_mio ? 'mio' : 'otro') }, hijos);
  }

  function insertarMensajesEnCaja(lista, forzarScroll) {
    var caja = $('mp-chat-mensajes');
    if (!caja) return;
    var estabaAbajo = (caja.scrollHeight - caja.scrollTop - caja.clientHeight) < 80;

    if (ultimoMsgIdChat === 0 && !lista.length) {
      caja.innerHTML = '';
      caja.appendChild(el('p', { clase: 'vacio', texto: 'sin mensajes todavía.' }));
      return;
    }

    var nuevos = lista.filter(function (m) { return m.id > ultimoMsgIdChat; });
    if (nuevos.length > 0) {
      var placeholderVacio = caja.querySelector('.vacio');
      if (placeholderVacio) placeholderVacio.remove();

      nuevos.forEach(function (m) {
        caja.appendChild(crearNodoMensajeMP(m));
        if (m.id > ultimoMsgIdChat) ultimoMsgIdChat = m.id;
      });

      if (forzarScroll || estabaAbajo) {
        caja.scrollTop = caja.scrollHeight;
      }
    }
  }

  async function refrescarMensajesChat(forzarScroll) {
    var destino = estado.chatActivo;
    if (!destino || refrescandoChat) return;
    var seq = solicitudChatSeq;
    refrescandoChat = true;

    try {
      var url = '/api/mp/chat/' + destino + (ultimoMsgIdChat > 0 ? '?after=' + ultimoMsgIdChat : '');
      var res = await fetch(url, { headers: headersAuth() });
      if (seq !== solicitudChatSeq || estado.chatActivo !== destino) return;
      if (!res.ok) {
        if (res.status === 403) cerrarChatMP();
        return;
      }
      var data = await res.json();
      if (seq !== solicitudChatSeq || estado.chatActivo !== destino) return;

      insertarMensajesEnCaja(data.mensajes || [], forzarScroll);
    } catch (e) {
    } finally {
      refrescandoChat = false;
    }
  }

  /* ---------- Tablones ---------- */
  function renderTableros(r) {
    var ul = $('lista-tableros');
    ul.innerHTML = '';
    Array.prototype.forEach.call(document.querySelectorAll('#orden-tableros a'), function (a) {
      a.className = a.getAttribute('data-orden') === estado.orden ? 'activo' : '';
    });
    if (estado.cargando) {
      ul.appendChild(el('li', { clase: 'vacio', texto: 'cargando...' }));
      return;
    }
    if (estado.errorCarga && !datos.tableros.length) {
      var linkReint = el('a', { href: '#', texto: 'reintentar' });
      linkReint.addEventListener('click', function (e) {
        e.preventDefault();
        cargarDatosDesdeServidor(false);
      });
      ul.appendChild(el('li', { clase: 'vacio' }, ['error al cargar · ', linkReint]));
      return;
    }
    if (!datos.tableros.length) {
      ul.appendChild(el('li', { clase: 'vacio', texto: 'sin tablones todavía.' }));
      return;
    }
    var lista = datos.tableros.slice();
    if (estado.orden === 'populares') {
      var puntos = {};
      lista.forEach(function (t) { puntos[t.no] = actividad(t); });
      lista.sort(function (a, b) { return (puntos[b.no] - puntos[a.no]) || (b.no - a.no); });
    } else {
      lista.sort(function (a, b) { return b.no - a.no; });
    }
    lista.slice(0, MAX_TABLEROS).forEach(function (t) {
      var totalPosts = postsDe(t.no).length;
      var a = el('a', { href: '#tablon-' + t.no, texto: t.titulo });
      if (r.tablero === t.no) a.className = 'activo';
      var badge = el('span', {
        clase: 'tablero-contador',
        texto: '(' + totalPosts + ')',
        title: totalPosts + (totalPosts === 1 ? ' post' : ' posts')
      });
      ul.appendChild(el('li', {}, [a, badge]));
    });
  }

  function renderInfoTablero(r) {
    var c = $('info-tablero');
    var ocultoPorBusquedaGlobal = estado.busquedaEjecutada && estado.tipoBusqueda !== 'posteos';
    c.hidden = r.vista !== 'tablero' || ocultoPorBusquedaGlobal;
    if (c.hidden) return;
    var t = r.tableroObj;
    c.innerHTML = '';
    var cuerpo = el('div', { clase: 'cuerpo' });
    if (t.thumb) {
      var img = el('img', { src: t.thumb, alt: t.titulo, clase: 'tablero-banner' });
      img.addEventListener('click', function () { abrirLightbox(t.thumb); });
      cuerpo.appendChild(img);
    }
    cuerpo.appendChild(el('h2', { texto: t.titulo }));
    cuerpo.appendChild(meta(t, t.no));
    cuerpo.appendChild(el('p', { clase: 'contenido', texto: t.descripcion }));

    var acciones = [el('a', { href: '#', texto: '< ir al foro libre' })];
    var btnSeg = crearBotonSeguirEnItem(t, 'tablero', t.no);
    if (btnSeg) acciones.push(btnSeg);

    if (soyStaff() || Boolean(t.es_mio)) {
      acciones.push(crearBotonBorrar('tablero', t.no));
    }
    cuerpo.appendChild(el('p', { clase: 'post-pie-acciones' }, acciones));
    c.appendChild(cuerpo);
  }

  /* ---------- Calendario ---------- */
  function renderCalendario(r) {
    var conPosts = {};
    postsDe(r.tablero).forEach(function (p) { conPosts[claveDia(p.fecha)] = true; });

    $('cal-titulo').textContent = MESES[estado.mes] + ' ' + estado.anio;
    var cuerpo = $('cal-cuerpo');
    cuerpo.innerHTML = '';

    var primero = new Date(estado.anio, estado.mes, 1);
    var inicio = new Date(estado.anio, estado.mes, 1 - primero.getDay());
    var claveHoy = claveDe(new Date());

    for (var s = 0; s < 6; s++) {
      var fila = el('tr');
      var primerDia = new Date(inicio.getFullYear(), inicio.getMonth(), inicio.getDate() + s * 7);
      if (s > 0 && primerDia.getMonth() !== estado.mes) break;

      for (var d = 0; d < 7; d++) {
        var dia = new Date(inicio.getFullYear(), inicio.getMonth(), inicio.getDate() + s * 7 + d);
        var clave = claveDe(dia);
        var clases = [];
        if (dia.getMonth() !== estado.mes) clases.push('fuera');
        if (clave === claveHoy) clases.push('hoy');
        if (clave === estado.fecha) clases.push('seleccionado');
        var td = el('td', { clase: clases.join(' ') });

        if (conPosts[clave]) {
          var a = el('a', { href: '#', texto: String(dia.getDate()) });
          a.addEventListener('click', (function (c) {
            return function (e) {
              e.preventDefault();
              estado.fecha = (estado.fecha === c) ? null : c;
              estado.pagina = 1;
              volverAlListado();
            };
          })(clave));
          td.appendChild(a);
        } else {
          td.textContent = dia.getDate();
        }
        fila.appendChild(td);
      }
      cuerpo.appendChild(fila);
    }
  }

  /* ---------- Feed de Publicaciones y Resultados de Búsqueda ---------- */
  function articuloPost(p, enVistaGlobal) {
    var n = p.respuestas.length;
    var esBitacora = p.tipo === 'bitacora';
    var numEntregas = (p.entregas && p.entregas.length) || 0;
    var resumen = p.contenido.length > 240 ? p.contenido.slice(0, 240) + '…' : p.contenido;
    var art = el('article', { clase: 'post', id: 'post-' + p.no });

    if (p.thumb) {
      art.appendChild(el('a', { href: '#hilo-' + p.no, clase: 'post-thumb' }, [
        el('img', { src: p.thumb, alt: p.titulo, loading: 'lazy' })
      ]));
    }

    var cabeceraTitulo = [el('h3', {}, [el('a', { href: '#hilo-' + p.no, texto: p.titulo })])];
    if (esBitacora) {
      cabeceraTitulo.push(el('span', { clase: 'badge-bitacora', texto: 'blog' }));
    } else if (enVistaGlobal && p.tablero) {
      var tabObj = buscarTablero(p.tablero);
      if (tabObj) {
        cabeceraTitulo.push(
          el('a', { href: '#tablon-' + tabObj.no, clase: 'badge-tablero', texto: tabObj.titulo })
        );
      }
    }

    var acciones = [
      el('a', { href: '#hilo-' + p.no, texto: esBitacora ? 'leer blog' : 'abrir hilo' })
    ];

    if (esBitacora && numEntregas > 0) {
      acciones.push(el('span', {
        clase: 'post-respuestas',
        texto: (numEntregas + 1) + ' partes'
      }));
    }

    if (!esBitacora || p.permite_comentarios || n > 0) {
      acciones.push(el('span', {
        clase: 'post-respuestas',
        texto: n + (n === 1 ? ' respuesta' : ' respuestas')
      }));
    } else if (esBitacora && !p.permite_comentarios) {
      acciones.push(el('span', { clase: 'post-respuestas', texto: 'solo lectura' }));
    }

    var btnSeg = crearBotonSeguirEnItem(p, 'post', p.no);
    if (btnSeg) acciones.push(btnSeg);

    if (soyStaff() || Boolean(p.es_mio)) {
      acciones.push(crearBotonBorrar('post', p.no));
    }

    art.appendChild(el('div', { clase: 'post-info' }, [
      el('div', { clase: 'post-cabecera-titulo' }, cabeceraTitulo),
      meta(p, p.no),
      el('p', { clase: 'post-resumen contenido', texto: resumen }),
      el('p', { clase: 'post-pie-acciones' }, acciones)
    ]));

    return art;
  }

  function renderFeed(r) {
    var cont = $('lista-posts');
    var resTabsDiv = $('resultados-tableros');
    cont.innerHTML = '';
    resTabsDiv.innerHTML = '';

    if (estado.busquedaEjecutada && estado.tipoBusqueda === 'usuarios') {
      $('feed-titulo').textContent = estado.texto
        ? 'usuarios: «' + estado.texto + '»'
        : 'usuarios';
      $('paginacion').hidden = true;

      if (estado.buscandoUsuarios) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'buscando...' }));
        return;
      }
      if (!estado.usuariosBuscados.length) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'sin resultados.' }));
        return;
      }
      estado.usuariosBuscados.forEach(function (u) {
        cont.appendChild(renderTarjetaUsuarioBuscado(u));
      });
      return;
    }

    if (estado.busquedaEjecutada && estado.tipoBusqueda === 'tablones') {
      $('feed-titulo').textContent = estado.texto
        ? 'tablones: «' + estado.texto + '»'
        : 'tablones';
      $('paginacion').hidden = true;

      if (estado.cargando) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'cargando...' }));
        return;
      }

      var tabsFiltrados = datos.tableros.filter(function (t) {
        if (estado.fecha && claveDia(t.fecha) !== estado.fecha) return false;
        if (!estado.texto) return true;
        return (t.titulo + ' ' + t.descripcion + ' ' + t.nombre).toLowerCase().indexOf(estado.texto) >= 0;
      });

      if (!tabsFiltrados.length) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'sin resultados.' }));
        return;
      }

      tabsFiltrados.forEach(function (t) {
        var n = postsDe(t.no).length;
        var desc = t.descripcion.length > 160 ? t.descripcion.slice(0, 160) + '…' : t.descripcion;
        cont.appendChild(el('div', { clase: 'tablero-resultado' }, [
          el('a', { href: '#tablon-' + t.no, texto: t.titulo }),
          el('span', { clase: 'post-respuestas', texto: ' · ' + n + (n === 1 ? ' post' : ' posts') }),
          el('p', { clase: 'post-meta', texto: 'por ' + (t.autor_username ? '@' + t.autor_username : t.nombre) + ' · ' + formatoHora(t.fecha) }),
          el('p', { clase: 'contenido', texto: desc })
        ]));
      });
      return;
    }

    $('feed-titulo').textContent = r.vista === 'tablero' ? 'posts del tablón' : 'posts recientes';

    if (estado.cargando) {
      cont.appendChild(el('p', { clase: 'vacio', texto: 'cargando publicaciones...' }));
      $('paginacion').hidden = true;
      return;
    }

    if (estado.errorCarga && !datos.posts.length) {
      var btnReintentar = el('a', { href: '#', texto: 'reintentar carga' });
      btnReintentar.addEventListener('click', function (e) {
        e.preventDefault();
        cargarDatosDesdeServidor(false);
      });
      cont.appendChild(el('p', { clase: 'vacio' }, [
        'no se pudieron cargar las publicaciones · ',
        btnReintentar
      ]));
      $('paginacion').hidden = true;
      return;
    }

    var lista = postsDe(r.tablero).filter(function (p) {
      if (estado.fecha && claveDia(p.fecha) !== estado.fecha) return false;
      if (estado.busquedaEjecutada && estado.texto) {
        var tabObj = p.tablero ? buscarTablero(p.tablero) : null;
        var tabNombre = tabObj ? tabObj.titulo : '';
        var h = (p.titulo + ' ' + p.contenido + ' ' + p.nombre + ' ' + tabNombre).toLowerCase();
        if (h.indexOf(estado.texto) < 0) return false;
      }
      return true;
    }).sort(function (a, b) { return a.bump < b.bump ? 1 : (a.bump > b.bump ? -1 : 0); });

    if (!lista.length) {
      var filtrado = estado.fecha || (estado.busquedaEjecutada && estado.texto);
      cont.appendChild(el('p', {
        clase: 'vacio',
        texto: filtrado ? 'sin resultados.' : 'todavía no hay posts.'
      }));
    } else {
      var inicio = (estado.pagina - 1) * POR_PAGINA;
      var enVistaGlobal = r.vista === 'inicio';
      lista.slice(inicio, inicio + POR_PAGINA).forEach(function (p, i) {
        if (i > 0) cont.appendChild(el('hr'));
        cont.appendChild(articuloPost(p, enVistaGlobal));
      });
    }
    renderPaginacion(lista.length);
  }

  function renderPaginacion(total) {
    var nav = $('paginacion');
    var paginas = Math.ceil(total / POR_PAGINA);
    nav.innerHTML = '';
    nav.hidden = paginas <= 1;
    if (paginas <= 1) return;
    if (estado.pagina > paginas) estado.pagina = paginas;

    function enlace(txt, pag) {
      var a = el('a', { href: '#', texto: txt });
      a.addEventListener('click', function (e) {
        e.preventDefault();
        estado.pagina = pag;
        render();
        window.scrollTo(0, 0);
      });
      return a;
    }

    if (estado.pagina > 1) nav.appendChild(enlace('< anterior', estado.pagina - 1));
    for (var i = 1; i <= paginas; i++) {
      nav.appendChild(i === estado.pagina ? el('strong', { texto: String(i) }) : enlace(String(i), i));
    }
    if (estado.pagina < paginas) nav.appendChild(enlace('siguiente >', estado.pagina + 1));
  }

  function renderFiltro() {
    var partes = [];
    if (estado.fecha) {
      var f = estado.fecha.split('-');
      partes.push('día: ' + f[2] + '/' + f[1] + '/' + f[0]);
    }
    if (estado.busquedaEjecutada) {
      var etiquetaTipo = estado.tipoBusqueda === 'tablones'
        ? 'tablón'
        : estado.tipoBusqueda === 'usuarios'
          ? 'usuario'
          : 'posteos';
      if (estado.texto) {
        partes.push(etiquetaTipo + ': «' + estado.texto + '»');
      } else if (estado.tipoBusqueda !== 'posteos') {
        partes.push('viendo: ' + etiquetaTipo);
      }
    }
    $('filtro').hidden = !partes.length;
    $('filtro-texto').textContent = partes.join(' · ');
  }

  /* ---------- Lectura de Hilos y Respuestas Anidadas ---------- */
  function actualizarIndicador() {
    var n = estado.respondiendoA;
    $('responder-a').hidden = !n;
    $('responder-a-texto').textContent = n ? 'respondiendo al comentario no.' + n : '';
  }

  function responderA(no) {
    estado.respondiendoA = no;
    actualizarIndicador();
    $('responder').open = true;
    $('responder').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('r-comentario').focus({ preventScroll: true });
  }

  function renderHilo(r) {
    var p = r.post;
    var esBitacora = p.tipo === 'bitacora';
    var esMio = Boolean(p.es_mio);
    $('volver').setAttribute('href', p.tablero ? '#tablon-' + p.tablero : '#');

    if (hiloActual !== p.no) {
      hiloActual = p.no;
      estado.respondiendoA = null;
      $('form-responder').reset();
      if ($('form-continuar-bitacora')) $('form-continuar-bitacora').reset();
      limpiarPreviewArchivo('r');
      limpiarPreviewArchivo('b');
      window.scrollTo(0, 0);
    }

    var cont = $('hilo-post');
    cont.innerHTML = '';
    var art = el('article', { clase: 'post post-completo' });
    if (p.thumb) {
      var imgOp = el('img', { src: p.thumb, alt: p.titulo });
      imgOp.addEventListener('click', function () { abrirLightbox(p.thumb); });
      art.appendChild(el('div', { clase: 'post-thumb' }, [imgOp]));
    }

    var tituloCab = [el('h3', { texto: p.titulo })];
    if (esBitacora) {
      tituloCab.push(el('span', { clase: 'badge-bitacora', texto: 'blog · parte 1' }));
    }

    var accionesOp = [];
    var btnSegOp = crearBotonSeguirEnItem(p, 'post', p.no);
    if (btnSegOp) accionesOp.push(btnSegOp);

    if (esBitacora && (esMio || soyStaff())) {
      var btnToggleCom = el('a', {
        href: '#',
        texto: p.permite_comentarios ? 'desactivar comentarios' : 'activar comentarios'
      });
      btnToggleCom.addEventListener('click', function (e) {
        e.preventDefault();
        toggleComentariosBitacora(p.no, !p.permite_comentarios);
      });
      accionesOp.push(btnToggleCom);
    }
    if (soyStaff() || esMio) {
      accionesOp.push(crearBotonBorrar('post', p.no));
    }

    art.appendChild(el('div', { clase: 'post-info' }, [
      el('div', { clase: 'post-cabecera-titulo' }, tituloCab),
      meta(p, p.no),
      el('p', { clase: 'contenido', texto: p.contenido }),
      accionesOp.length ? el('p', { clase: 'post-pie-acciones' }, accionesOp) : ''
    ]));
    cont.appendChild(art);

    var entCont = $('bitacora-entregas-lista');
    var entregas = p.entregas || [];
    entCont.innerHTML = '';
    entCont.hidden = !esBitacora || entregas.length === 0;
    if (esBitacora && entregas.length > 0) {
      entregas.forEach(function (ent, idx) {
        var cabIzq = el('span', {}, [
          el('strong', { texto: 'parte ' + (idx + 2) }),
          ' · ',
          el('span', { texto: formatoHora(ent.fecha), title: formatoFechaCompleta(ent.fecha) }),
          ' · no.' + ent.no
        ]);
        var cabHijos = [cabIzq];
        if (esMio || soyStaff()) {
          var btnDelEnt = el('a', { href: '#', clase: 'btn-borrar', texto: 'borrar' });
          btnDelEnt.addEventListener('click', function (e) {
            e.preventDefault();
            if (btnDelEnt.dataset.confirmado === '1') {
              borrarEntregaBitacora(ent.no, p.no);
            } else {
              btnDelEnt.dataset.confirmado = '1';
              btnDelEnt.textContent = '¿confirmar borrado?';
              setTimeout(function () {
                if (btnDelEnt.parentNode) {
                  btnDelEnt.dataset.confirmado = '';
                  btnDelEnt.textContent = 'borrar';
                }
              }, 3500);
            }
          });
          cabHijos.push(btnDelEnt);
        }

        var bloque = el('article', { clase: 'bitacora-entrega', id: 'ent-' + ent.no }, [
          el('div', { clase: 'bitacora-entrega-cab' }, cabHijos)
        ]);
        if (ent.imagen) {
          var imgEnt = el('img', { src: ent.imagen, alt: 'imagen de blog', loading: 'lazy' });
          imgEnt.addEventListener('click', function () { abrirLightbox(ent.imagen); });
          bloque.appendChild(imgEnt);
        }
        if (ent.contenido) {
          bloque.appendChild(el('p', { clase: 'contenido', texto: ent.contenido }));
        }
        entCont.appendChild(bloque);
      });
    }

    if ($('continuar-bitacora')) {
      $('continuar-bitacora').hidden = !(esBitacora && esMio);
    }

    var puedeComentar = !esBitacora || p.permite_comentarios;
    if ($('ir-a-responder')) {
      $('ir-a-responder').hidden = !puedeComentar;
    }
    if ($('zona-comentarios-titulo')) {
      $('zona-comentarios-titulo').hidden = !esBitacora;
    }
    if ($('aviso-comentarios-cerrados')) {
      $('aviso-comentarios-cerrados').hidden = !(esBitacora && !p.permite_comentarios);
    }
    if ($('responder')) {
      $('responder').hidden = !puedeComentar;
    }

    var resp = $('hilo-respuestas');
    resp.innerHTML = '';

    function crearRespuesta(x, esPrincipal) {
      var d = el('div', { clase: 'respuesta', id: 'r-' + x.no }, [meta(x, x.no)]);
      if (x.imagen) {
        var imgResp = el('img', { src: x.imagen, alt: 'imagen adjunta', loading: 'lazy' });
        imgResp.addEventListener('click', function () { abrirLightbox(x.imagen); });
        d.appendChild(imgResp);
      }
      d.appendChild(el('p', { clase: 'contenido', texto: x.contenido }));

      var accionesResp = [];
      if (esPrincipal) {
        var a = el('a', { href: '#', texto: 'responder' });
        a.addEventListener('click', function (e) {
          e.preventDefault();
          responderA(x.no);
        });
        accionesResp.push(a);
      }
      var btnSegR = crearBotonSeguirEnItem(x, 'respuesta', x.no);
      if (btnSegR) accionesResp.push(btnSegR);

      if (soyStaff() || Boolean(x.es_mio)) {
        accionesResp.push(crearBotonBorrar('respuesta', x.no, p.no));
      }

      if (accionesResp.length) {
        d.appendChild(el('p', { clase: 'acciones' }, accionesResp));
      }
      return d;
    }

    p.respuestas.filter(function (x) { return !x.padre; }).forEach(function (x) {
      var caja = el('div', { clase: 'comentario' }, [crearRespuesta(x, true)]);
      var hijos = p.respuestas.filter(function (y) { return y.padre === x.no; });
      if (hijos.length) {
        var sub = el('div', { clase: 'sub-respuestas' });
        hijos.forEach(function (y) { sub.appendChild(crearRespuesta(y, false)); });
        caja.appendChild(sub);
      }
      resp.appendChild(caja);
    });
    actualizarIndicador();
  }

  /* ---------- Vista de Base de Datos (Solo Cuenta Administradora) ---------- */
  async function cargarBaseDatosAdmin() {
    if (!soyAdmin()) {
      ir('');
      return;
    }
    estado.adminDbCargando = true;
    renderContenidoAdminDB();
    try {
      var res = await fetchConTimeout('/api/admin/base-datos', { headers: headersAuth() }, 20000);
      var data = await res.json();
      if (!res.ok) {
        mostrarAviso($('vista-admin-db'), data.error || 'no se pudo cargar la base de datos.', true);
        estado.adminDbData = null;
      } else {
        estado.adminDbData = data;
      }
    } catch (e) {
      mostrarAviso($('vista-admin-db'), 'error de red al consultar la base de datos.', true);
    } finally {
      estado.adminDbCargando = false;
      renderContenidoAdminDB();
    }
  }

  function renderVistaAdminDB() {
    if (!soyAdmin()) {
      ir('');
      return;
    }
    if (!estado.adminDbData && !estado.adminDbCargando) {
      cargarBaseDatosAdmin();
      return;
    }
    renderContenidoAdminDB();
  }

  function renderContenidoAdminDB() {
    var statsBox = $('admin-db-stats');
    var cont = $('admin-db-contenido');
    if (!statsBox || !cont) return;

    var controlesTabs = $('vista-admin-db').querySelector('.acceso-tabs');
    if (controlesTabs && !$('tab-db-auditoria')) {
      var btnAud = el('button', { type: 'button', id: 'tab-db-auditoria', clase: 'tab-creacion', texto: 'actividad / telemetría' });
      btnAud.addEventListener('click', function () {
        estado.adminDbTab = 'auditoria';
        renderContenidoAdminDB();
      });
      controlesTabs.appendChild(btnAud);
    }

    $('tab-db-usuarios').className = 'tab-creacion' + (estado.adminDbTab === 'usuarios' ? ' activo' : '');
    $('tab-db-tableros').className = 'tab-creacion' + (estado.adminDbTab === 'tableros' ? ' activo' : '');
    $('tab-db-posts').className = 'tab-creacion' + (estado.adminDbTab === 'posts' ? ' activo' : '');
    if ($('tab-db-auditoria')) {
      $('tab-db-auditoria').className = 'tab-creacion' + (estado.adminDbTab === 'auditoria' ? ' activo' : '');
    }

    if (estado.adminDbCargando || !estado.adminDbData) {
      statsBox.innerHTML = '';
      cont.innerHTML = '<p class="vacio">cargando registros de la base de datos...</p>';
      return;
    }

    var st = estado.adminDbData.stats || {};
    statsBox.innerHTML = '';
    [
      { n: st.usuarios || 0, l: 'usuarios registrados' },
      { n: st.moderadores || 0, l: 'moderadores activos' },
      { n: st.sesiones_activas || 0, l: 'sesiones abiertas' },
      { n: st.ips_unicas || 0, l: 'ips únicas registradas' },
      { n: st.tableros || 0, l: 'tablones creados' },
      { n: st.posts || 0, l: 'posts normales' },
      { n: st.blogs || 0, l: 'blogs (' + (st.entregas_blog || 0) + ' partes extra)' },
      { n: st.respuestas || 0, l: 'comentarios totales' },
      { n: st.mensajes_privados || 0, l: 'mensajes de chat' },
      { n: st.amistades_activas || 0, l: 'amigos mutuos' },
      { n: st.seguimientos_totales || 0, l: 'seguimientos totales' }
    ].forEach(function (item) {
      statsBox.appendChild(el('div', { clase: 'admin-stat-card' }, [
        el('span', { clase: 'admin-stat-num', texto: String(item.n) }),
        el('span', { clase: 'admin-stat-lbl', texto: item.l })
      ]));
    });

    var q = (estado.adminDbFiltro || '').toLowerCase();
    cont.innerHTML = '';

    if (estado.adminDbTab === 'usuarios') {
      var usuarios = (estado.adminDbData.usuarios || []).filter(function (u) {
        if (!q) return true;
        var blob = [
          u.id, u.username, u.email || '', u.user_id, u.bio || '',
          u.ultima_ip || '', u.ultimo_user_agent || '',
          u.es_moderador ? 'moderador' : ''
        ].join(' ').toLowerCase();
        return blob.indexOf(q) >= 0;
      });

      if (!usuarios.length) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'sin resultados.' }));
        return;
      }

      usuarios.forEach(function (u) {
        var card = el('div', { clase: 'admin-usuario-card' });

        var av = u.avatar
          ? el('img', {
              src: u.avatar,
              alt: u.username,
              clase: 'sesion-avatar' + (u.sin_marco_avatar ? ' sin-marco' : '')
            })
          : el('span', { clase: 'sesion-avatar-fallback', texto: u.username.slice(0, 1).toUpperCase() });

        var badgeRol = u.es_admin
          ? el('span', { clase: 'badge-cuenta', texto: ' admin' })
          : u.es_moderador
            ? el('span', { clase: 'badge-cuenta', texto: ' moderador' })
            : '';

        var cab = el('div', { clase: 'admin-usuario-cab' }, [
          av,
          el('div', { clase: 'admin-usuario-titulos' }, [
            el('div', {}, [
              el('a', {
                href: '#perfil-' + encodeURIComponent(u.username),
                clase: 'admin-usuario-nombre',
                texto: '@' + u.username
              }),
              badgeRol,
              el('span', { clase: 'post-meta', texto: ' · db #' + u.id + ' · id #' + u.user_id })
            ]),
            el('div', {
              clase: 'admin-usuario-email',
              texto: 'correo: ' + (u.email || '(sin correo registrado)')
            })
          ])
        ]);
        card.appendChild(cab);

        var grid = el('div', { clase: 'admin-usuario-grid' }, [
          el('div', { texto: 'registro: ' + formatoFechaCompleta(u.creado_en) }),
          el('div', { texto: 'última conexión: ' + (u.ultima_conexion ? formatoFechaCompleta(u.ultima_conexion) : formatoFechaCompleta(u.creado_en)) }),
          el('div', { texto: 'inicios de sesión: ' + (u.total_inicios_sesion || 1) + ' (' + (u.sesiones_activas || 0) + ' activas)' }),
          el('div', { texto: 'privacidad: ' + (u.cuenta_privada ? 'privada' : 'pública') }),
          el('div', { texto: 'publicaciones: ' + u.total_posts + ' posts · ' + (u.total_blogs || 0) + ' blogs · ' + u.total_tableros + ' tablones' }),
          el('div', { texto: 'interacción: ' + u.total_respuestas + ' comentarios · ' + (u.total_amigos || 0) + ' amigos' }),
          el('div', { texto: 'chats: ' + (u.total_mps_enviados || 0) + ' enviados · ' + (u.total_mps_recibidos || 0) + ' recibidos' }),
          el('div', { texto: 'última ip: ' + (u.ultima_ip || 'sin registrar') })
        ]);
        card.appendChild(grid);

        if (u.ultimo_user_agent) {
          card.appendChild(el('p', { clase: 'admin-usuario-bio', texto: 'dispositivo / navegador: ' + u.ultimo_user_agent }));
        }

        if (u.bio) {
          card.appendChild(el('p', { clase: 'admin-usuario-bio', texto: 'bio: ' + u.bio }));
        }

        var acciones = [
          el('a', { href: '#perfil-' + encodeURIComponent(u.username), texto: 'ver perfil' })
        ];
        if (u.banner) {
          var verBn = el('a', { href: '#', texto: 'ver banner' });
          verBn.addEventListener('click', function (e) {
            e.preventDefault();
            abrirLightbox(u.banner);
          });
          acciones.push(verBn);
        }

        if (!u.es_admin) {
          var btnMod = el('a', {
            href: '#',
            clase: u.es_moderador ? 'btn-borrar' : 'btn-conectar',
            texto: u.es_moderador ? 'quitar moderador' : 'hacer moderador'
          });
          btnMod.addEventListener('click', async function (e) {
            e.preventDefault();
            var nuevoEstadoMod = !u.es_moderador;
            var modRes = await fetch('/api/admin/usuarios/' + u.id + '/moderador', {
              method: 'POST',
              headers: headersAuth({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ esModerador: nuevoEstadoMod })
            });
            var modData = await modRes.json();
            if (modRes.ok) {
              mostrarAviso(
                $('vista-admin-db'),
                nuevoEstadoMod
                  ? '@' + u.username + ' ahora es moderador.'
                  : 'se quitó el rol de moderador a @' + u.username + '.',
                false
              );
              cargarBaseDatosAdmin();
            } else {
              mostrarAviso($('vista-admin-db'), modData.error || 'no se pudo cambiar el rol.', true);
            }
          });
          acciones.push(btnMod);

          var btnDelUser = el('a', { href: '#', clase: 'btn-borrar', texto: 'eliminar cuenta' });
          btnDelUser.addEventListener('click', async function (e) {
            e.preventDefault();
            if (btnDelUser.dataset.confirmado !== '1') {
              btnDelUser.dataset.confirmado = '1';
              btnDelUser.textContent = '¿confirmar eliminación de @' + u.username + '?';
              setTimeout(function () {
                if (btnDelUser.parentNode) {
                  btnDelUser.dataset.confirmado = '';
                  btnDelUser.textContent = 'eliminar cuenta';
                }
              }, 4000);
              return;
            }
            var delRes = await fetch('/api/admin/usuarios/' + u.id, {
              method: 'DELETE',
              headers: headersAuth()
            });
            if (delRes.ok) {
              mostrarAviso($('vista-admin-db'), 'cuenta @' + u.username + ' eliminada.', false);
              cargarBaseDatosAdmin();
              cargarDatosDesdeServidor(true);
            } else {
              mostrarAviso($('vista-admin-db'), 'no se pudo eliminar la cuenta.', true);
            }
          });
          acciones.push(btnDelUser);
        }

        card.appendChild(el('p', { clase: 'post-pie-acciones' }, acciones));
        cont.appendChild(card);
      });
    } else if (estado.adminDbTab === 'tableros') {
      var tabs = (estado.adminDbData.tableros || []).filter(function (t) {
        if (!q) return true;
        return [t.no, t.titulo, t.descripcion, t.nombre, t.autor_username || '', t.autor_id].join(' ').toLowerCase().indexOf(q) >= 0;
      });
      if (!tabs.length) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'sin resultados.' }));
        return;
      }
      tabs.forEach(function (t) {
        cont.appendChild(el('div', { clase: 'tablero-resultado' }, [
          el('a', { href: '#tablon-' + t.no, texto: '#' + t.no + ' · ' + t.titulo }),
          el('span', {
            clase: 'post-meta',
            texto: ' · por ' + (t.autor_username ? '@' + t.autor_username : t.nombre) + ' (#' + t.autor_id + ') · ' + (t.total_posts || 0) + ' posts · ' + formatoFechaCompleta(t.fecha)
          }),
          el('p', { clase: 'contenido', texto: t.descripcion })
        ]));
      });
    } else if (estado.adminDbTab === 'auditoria') {
      var logs = (estado.adminDbData.auditoria || []).filter(function (a) {
        if (!q) return true;
        return [a.actor_id || '', a.actor_username || '', a.accion || '', a.detalle || '', a.ip || '', a.idioma || '', a.user_agent || ''].join(' ').toLowerCase().indexOf(q) >= 0;
      });
      if (!logs.length) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'sin resultados.' }));
        return;
      }
      logs.forEach(function (a) {
        var quien = a.actor_username ? '@' + a.actor_username + ' (#' + (a.actor_id || '?') + ')' : 'invitado #' + (a.actor_id || '?');
        cont.appendChild(el('div', { clase: 'tablero-resultado' }, [
          el('strong', { texto: a.accion + ' ' }),
          el('span', { texto: quien + ' · ' + formatoFechaCompleta(a.fecha) }),
          el('p', { clase: 'contenido', texto: a.detalle || '(sin detalle)' }),
          el('p', {
            clase: 'post-meta',
            texto: 'ip: ' + (a.ip || '?') + (a.idioma ? ' · idioma: ' + a.idioma : '') + (a.user_agent ? ' · ' + a.user_agent : '')
          })
        ]));
      });
    } else {
      var posts = (estado.adminDbData.posts || []).filter(function (p) {
        if (!q) return true;
        return [p.no, p.titulo, p.tipo || '', p.nombre, p.autor_username || '', p.autor_id].join(' ').toLowerCase().indexOf(q) >= 0;
      });
      if (!posts.length) {
        cont.appendChild(el('p', { clase: 'vacio', texto: 'sin resultados.' }));
        return;
      }
      posts.forEach(function (p) {
        var etiquetaTipo = p.tipo === 'bitacora'
          ? ' (blog · ' + ((p.total_partes || 0) + 1) + ' partes)'
          : '';
        cont.appendChild(el('div', { clase: 'tablero-resultado' }, [
          el('a', { href: '#hilo-' + p.no, texto: 'no.' + p.no + ' · ' + p.titulo + etiquetaTipo }),
          el('span', {
            clase: 'post-meta',
            texto: ' · por ' + (p.autor_username ? '@' + p.autor_username : p.nombre) + ' (#' + p.autor_id + ') · ' + (p.total_respuestas || 0) + ' respuestas · ' + formatoFechaCompleta(p.fecha)
          })
        ]));
      });
    }
  }

  /* ---------- Vistas previas de imágenes en formularios ---------- */
  function configurarPreviewArchivo(prefijo, inputEl, boxEl, imgEl, quitarBtn, contenedorAviso) {
    if (!inputEl || !boxEl || !imgEl) return;

    inputEl.addEventListener('change', function () {
      var archivo = inputEl.files[0];
      if (!archivo) {
        limpiarPreviewArchivo(prefijo);
        return;
      }
      if (archivo.size > MAX_IMAGEN_BYTES) {
        mostrarAviso(contenedorAviso, 'la imagen pesa demasiado (máximo 5 mb).', true);
        limpiarPreviewArchivo(prefijo);
        return;
      }
      var reader = new FileReader();
      reader.onload = function (ev) {
        imgEl.src = ev.target.result;
        boxEl.hidden = false;
      };
      reader.readAsDataURL(archivo);
    });

    if (quitarBtn) {
      quitarBtn.addEventListener('click', function (e) {
        e.preventDefault();
        limpiarPreviewArchivo(prefijo);
      });
    }
  }

  function limpiarPreviewArchivo(prefijo) {
    if (prefijo === 'crear') {
      if ($('thumbnail')) $('thumbnail').value = '';
      if ($('crear-preview-box')) $('crear-preview-box').hidden = true;
      if ($('crear-preview-img')) $('crear-preview-img').src = '';
    } else if (prefijo === 'r') {
      if ($('r-imagen')) $('r-imagen').value = '';
      if ($('r-preview-box')) $('r-preview-box').hidden = true;
      if ($('r-preview-img')) $('r-preview-img').src = '';
    } else if (prefijo === 'b') {
      if ($('b-imagen')) $('b-imagen').value = '';
      if ($('b-preview-box')) $('b-preview-box').hidden = true;
      if ($('b-preview-img')) $('b-preview-img').src = '';
    }
  }

  /* ---------- Cambio de pestaña en Crear Publicación ---------- */
  function cambiarModoCreacion(modo) {
    var esTablero = modo === 'tablero';
    var esBitacora = modo === 'bitacora';
    $('input-tipo').value = modo;

    $('tab-tipo-post').className = 'tab-creacion' + (modo === 'post' ? ' activo' : '');
    $('tab-tipo-post').setAttribute('aria-selected', String(modo === 'post'));
    $('tab-tipo-bitacora').className = 'tab-creacion' + (esBitacora ? ' activo' : '');
    $('tab-tipo-bitacora').setAttribute('aria-selected', String(esBitacora));
    if ($('tab-tipo-tablero')) {
      $('tab-tipo-tablero').className = 'tab-creacion' + (esTablero ? ' activo' : '');
      $('tab-tipo-tablero').setAttribute('aria-selected', String(esTablero));
    }

    if ($('campo-opciones-bitacora')) {
      $('campo-opciones-bitacora').hidden = !esBitacora;
    }

    if (esTablero) {
      $('label-titulo').textContent = 'nombre del tablón *';
      $('titulo').placeholder = 'ej: música electrónica, programación, libros...';
      $('titulo').maxLength = 60;
      $('label-contenido').textContent = 'descripción del tablón *';
      $('contenido').placeholder = 'explica de qué trata este tablón...';
      $('contenido').maxLength = 2000;
      $('btn-publicar').textContent = 'crear tablón';
    } else if (esBitacora) {
      $('label-titulo').textContent = 'título del blog *';
      $('titulo').placeholder = 'escribe un título para tu blog...';
      $('titulo').maxLength = 100;
      $('label-contenido').textContent = 'primera entrada *';
      $('contenido').placeholder = 'escribe la primera parte (luego podrás seguir agregando más abajo)...';
      $('contenido').maxLength = 5000;
      $('btn-publicar').textContent = 'publicar blog';
    } else {
      $('label-titulo').textContent = 'título del post *';
      $('titulo').placeholder = 'escribe un título claro...';
      $('titulo').maxLength = 100;
      $('label-contenido').textContent = 'contenido *';
      $('contenido').placeholder = 'escribe aquí tu mensaje...';
      $('contenido').maxLength = 5000;
      $('btn-publicar').textContent = 'publicar post';
    }
    $('titulo').setCustomValidity('');
    $('crear-contador').textContent = $('contenido').value.length + ' / ' + $('contenido').maxLength;
  }

  /* ---------- Eventos Globales ---------- */
  window.addEventListener('hashchange', function () {
    estado.pagina = 1;
    render();
  });

  if ($('lightbox-cerrar')) $('lightbox-cerrar').addEventListener('click', cerrarLightbox);
  if ($('lightbox')) {
    $('lightbox').addEventListener('click', function (e) {
      if (e.target === $('lightbox')) cerrarLightbox();
    });
  }
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('lightbox') && !$('lightbox').hidden) cerrarLightbox();
  });

  $('logo').addEventListener('click', function (e) {
    e.preventDefault();
    limpiarFiltros();
    ir('');
  });

  if ($('volver-desde-amigos')) {
    $('volver-desde-amigos').addEventListener('click', function (e) {
      e.preventDefault();
      ir('');
    });
  }
  if ($('volver-desde-perfil')) {
    $('volver-desde-perfil').addEventListener('click', function (e) {
      e.preventDefault();
      ir('');
    });
  }
  if ($('volver-desde-acceso')) {
    $('volver-desde-acceso').addEventListener('click', function (e) {
      e.preventDefault();
      ir('');
    });
  }
  if ($('volver-desde-admin-db')) {
    $('volver-desde-admin-db').addEventListener('click', function (e) {
      e.preventDefault();
      ir('');
    });
  }

  // Pestañas de Base de Datos Admin
  if ($('tab-db-usuarios')) {
    $('tab-db-usuarios').addEventListener('click', function () {
      estado.adminDbTab = 'usuarios';
      renderContenidoAdminDB();
    });
  }
  if ($('tab-db-tableros')) {
    $('tab-db-tableros').addEventListener('click', function () {
      estado.adminDbTab = 'tableros';
      renderContenidoAdminDB();
    });
  }
  if ($('tab-db-posts')) {
    $('tab-db-posts').addEventListener('click', function () {
      estado.adminDbTab = 'posts';
      renderContenidoAdminDB();
    });
  }
  if ($('admin-db-buscar')) {
    $('admin-db-buscar').addEventListener('input', function () {
      estado.adminDbFiltro = $('admin-db-buscar').value.trim();
      renderContenidoAdminDB();
    });
  }

  // Pestañas y envío de Login / Registro / Restablecer Contraseña
  var timerReenvioCodigo = null;
  var timerReenvioReset = null;

  function mostrarFormularioReset(mostrar) {
    if ($('form-auth')) $('form-auth').hidden = mostrar;
    if ($('form-reset-password')) $('form-reset-password').hidden = !mostrar;
    if (mostrar && $('reset-email')) {
      var posibleMail = $('auth-username') ? $('auth-username').value.trim() : '';
      if (posibleMail.indexOf('@') > 0 && !$('reset-email').value) {
        $('reset-email').value = posibleMail;
      }
      $('reset-email').focus();
    }
  }

  function cambiarTabAuth(modo) {
    var esReg = modo === 'registro';
    mostrarFormularioReset(false);
    $('auth-modo').value = modo;

    $('tab-auth-login').className = 'tab-creacion' + (modo === 'login' ? ' activo' : '');
    $('tab-auth-login').setAttribute('aria-selected', String(modo === 'login'));
    $('tab-auth-registro').className = 'tab-creacion' + (esReg ? ' activo' : '');
    $('tab-auth-registro').setAttribute('aria-selected', String(esReg));

    $('campo-auth-username').hidden = false;
    $('auth-username').required = true;
    $('label-auth-username').textContent = esReg
      ? 'nombre de usuario *'
      : 'usuario o correo *';
    $('auth-username').maxLength = esReg ? 30 : 120;

    $('campo-auth-email').hidden = !esReg;
    $('campo-auth-codigo').hidden = !esReg;
    $('campo-auth-password-confirm').hidden = !esReg;

    if ($('zona-link-reset')) {
      $('zona-link-reset').hidden = esReg;
    }

    $('auth-email').required = esReg;
    $('auth-codigo').required = esReg;
    $('auth-password-confirm').required = esReg;

    $('label-auth-password').textContent = 'contraseña *';
    $('auth-password').setAttribute('autocomplete', esReg ? 'new-password' : 'current-password');
    $('btn-auth-submit').textContent = esReg ? 'crear cuenta' : 'entrar';
  }

  if ($('tab-auth-login')) {
    $('tab-auth-login').addEventListener('click', function () { cambiarTabAuth('login'); });
  }
  if ($('tab-auth-registro')) {
    $('tab-auth-registro').addEventListener('click', function () { cambiarTabAuth('registro'); });
  }
  if ($('btn-abrir-reset')) {
    $('btn-abrir-reset').addEventListener('click', function (e) {
      e.preventDefault();
      if ($('auth-modo').value !== 'login') return;
      mostrarFormularioReset(true);
    });
  }
  if ($('btn-cancelar-reset')) {
    $('btn-cancelar-reset').addEventListener('click', function () {
      mostrarFormularioReset(false);
    });
  }
  if ($('btn-enviar-codigo-reset')) {
    $('btn-enviar-codigo-reset').addEventListener('click', async function () {
      var email = $('reset-email').value.trim();
      if (!email) {
        mostrarAviso($('vista-acceso'), 'escribe el correo asociado a tu cuenta.', true);
        $('reset-email').focus();
        return;
      }

      var btn = $('btn-enviar-codigo-reset');
      btn.disabled = true;
      btn.textContent = 'enviando...';

      try {
        var res = await fetch('/api/auth/enviar-codigo-reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email })
        });
        var data = await res.json();
        if (!res.ok) {
          mostrarAviso($('vista-acceso'), data.error || 'no se pudo enviar el código.', true);
          btn.disabled = false;
          btn.textContent = 'enviar código';
          return;
        }

        mostrarAviso($('vista-acceso'), data.mensaje || 'código enviado a tu correo.', false);
        $('reset-codigo').focus();

        var segs = 45;
        if (timerReenvioReset) clearInterval(timerReenvioReset);
        btn.textContent = 'reenviar (' + segs + 's)';
        timerReenvioReset = setInterval(function () {
          segs--;
          if (segs <= 0) {
            clearInterval(timerReenvioReset);
            timerReenvioReset = null;
            btn.disabled = false;
            btn.textContent = 'enviar código';
          } else {
            btn.textContent = 'reenviar (' + segs + 's)';
          }
        }, 1000);
      } catch (err) {
        mostrarAviso($('vista-acceso'), 'error de red al enviar el código.', true);
        btn.disabled = false;
        btn.textContent = 'enviar código';
      }
    });
  }
  if ($('form-reset-password')) {
    $('form-reset-password').addEventListener('submit', async function (e) {
      e.preventDefault();
      var email = $('reset-email').value.trim();
      var codigo = $('reset-codigo').value.trim();
      var nuevaPassword = $('reset-password').value;
      var confirmarPassword = $('reset-password-confirm').value;

      if (!email || !codigo || !nuevaPassword) return;
      if (nuevaPassword !== confirmarPassword) {
        mostrarAviso($('vista-acceso'), 'las contraseñas no coinciden.', true);
        $('reset-password-confirm').focus();
        return;
      }

      var btn = $('btn-reset-submit');
      btn.disabled = true;
      btn.textContent = 'guardando...';

      try {
        var res = await fetch('/api/auth/restablecer-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: email,
            codigo: codigo,
            nuevaPassword: nuevaPassword,
            confirmarPassword: confirmarPassword
          })
        });
        var data = await res.json();
        if (!res.ok) {
          mostrarAviso($('vista-acceso'), data.error || 'no se pudo restablecer la contraseña.', true);
          return;
        }

        $('form-reset-password').reset();
        cambiarTabAuth('login');
        $('auth-username').value = email;
        mostrarAviso($('vista-acceso'), data.mensaje || 'contraseña restablecida.', false);
      } catch (err) {
        mostrarAviso($('vista-acceso'), 'error de red al restablecer contraseña.', true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'guardar contraseña';
      }
    });
  }
  if ($('btn-seguir-invitado')) {
    $('btn-seguir-invitado').addEventListener('click', function () {
      ir('');
    });
  }

  if ($('btn-enviar-codigo')) {
    $('btn-enviar-codigo').addEventListener('click', async function () {
      var email = $('auth-email').value.trim();
      if (!email) {
        mostrarAviso($('vista-acceso'), 'escribe primero tu correo electrónico.', true);
        $('auth-email').focus();
        return;
      }

      var btn = $('btn-enviar-codigo');
      btn.disabled = true;
      btn.textContent = 'enviando...';

      try {
        var res = await fetch('/api/auth/enviar-codigo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email })
        });
        var data = await res.json();
        if (!res.ok) {
          mostrarAviso($('vista-acceso'), data.error || 'no se pudo enviar el código.', true);
          btn.disabled = false;
          btn.textContent = 'enviar código';
          return;
        }

        mostrarAviso($('vista-acceso'), data.mensaje || 'código enviado a tu correo.', false);
        $('auth-codigo').focus();

        var segs = 45;
        if (timerReenvioCodigo) clearInterval(timerReenvioCodigo);
        btn.textContent = 'reenviar (' + segs + 's)';
        timerReenvioCodigo = setInterval(function () {
          segs--;
          if (segs <= 0) {
            clearInterval(timerReenvioCodigo);
            timerReenvioCodigo = null;
            btn.disabled = false;
            btn.textContent = 'enviar código';
          } else {
            btn.textContent = 'reenviar (' + segs + 's)';
          }
        }, 1000);
      } catch (err) {
        mostrarAviso($('vista-acceso'), 'error de red al enviar el código.', true);
        btn.disabled = false;
        btn.textContent = 'enviar código';
      }
    });
  }

  if ($('form-auth')) {
    $('form-auth').addEventListener('submit', async function (e) {
      e.preventDefault();
      var modo = $('auth-modo').value;
      var username = $('auth-username').value.trim();
      var password = $('auth-password').value;

      if (!username || !password) return;

      var payload = { username: username, password: password };

      if (modo === 'registro') {
        var email = $('auth-email').value.trim();
        var codigo = $('auth-codigo').value.trim();
        var passwordConfirm = $('auth-password-confirm').value;

        if (password !== passwordConfirm) {
          mostrarAviso($('vista-acceso'), 'las contraseñas no coinciden.', true);
          $('auth-password-confirm').focus();
          return;
        }
        payload.email = email;
        payload.codigo = codigo;
        payload.passwordConfirm = passwordConfirm;
      }

      var btn = $('btn-auth-submit');
      btn.disabled = true;
      btn.textContent = modo === 'registro' ? 'creando cuenta...' : 'entrando...';

      try {
        var endpoint = modo === 'registro' ? '/api/auth/registro' : '/api/auth/login';
        var res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        var data = await res.json();
        if (!res.ok) {
          mostrarAviso($('vista-acceso'), data.error || 'no se pudo completar el acceso.', true);
          return;
        }

        sessionToken = data.sessionToken;
        localStorage.setItem('daithona_session_token', sessionToken);
        estado.cuenta = data.cuenta;
        estado.adminDbData = null;
        $('form-auth').reset();
        cambiarTabAuth('login');
        cerrarChatMP();
        await cargarDatosDesdeServidor(false);
        ir('perfil-' + encodeURIComponent(data.cuenta.username));
      } catch (err) {
        mostrarAviso($('vista-acceso'), 'error de red al autenticar.', true);
      } finally {
        btn.disabled = false;
        btn.textContent = $('auth-modo').value === 'registro' ? 'crear cuenta' : 'entrar';
      }
    });
  }

  // Editor de perfil
  if ($('btn-cancelar-perfil')) {
    $('btn-cancelar-perfil').addEventListener('click', function () {
      estado.editandoPerfil = false;
      if (estado.cuenta) renderVistaPerfil(estado.cuenta.username);
    });
  }

  if ($('form-editar-perfil')) {
    $('form-editar-perfil').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (!estado.cuenta) return;

      var nuevoNombre = $('edit-username').value.trim();
      if (!nuevoNombre) {
        mostrarAviso($('perfil-editor-box'), 'el nombre no puede estar vacío.', true);
        return;
      }

      var avFile = $('edit-avatar').files[0];
      var bnFile = $('edit-banner').files[0];
      if ((avFile && avFile.size > MAX_IMAGEN_BYTES) || (bnFile && bnFile.size > MAX_IMAGEN_BYTES)) {
        mostrarAviso($('perfil-editor-box'), 'cada imagen puede pesar como máximo 5 mb.', true);
        return;
      }

      var btn = $('btn-guardar-perfil');
      btn.disabled = true;
      btn.textContent = 'guardando...';

      try {
        var fd = new FormData();
        fd.append('username', nuevoNombre);
        fd.append('bio', $('edit-bio').value.trim());
        if ($('edit-sin-marco').checked) fd.append('sinMarcoAvatar', '1');
        if ($('edit-quitar-avatar').checked) fd.append('quitarAvatar', '1');
        if ($('edit-quitar-banner').checked) fd.append('quitarBanner', '1');
        if (avFile) fd.append('avatar', avFile);
        if (bnFile) fd.append('banner', bnFile);

        var res = await fetch('/api/perfil/editar', {
          method: 'POST',
          headers: headersAuth(),
          body: fd
        });
        var data = await res.json();
        if (!res.ok) {
          mostrarAviso($('perfil-editor-box'), data.error || 'no se pudo guardar el perfil.', true);
          return;
        }

        estado.cuenta = data.cuenta;
        estado.editandoPerfil = false;
        perfilActualUsuario = '';
        await cargarDatosDesdeServidor(true);
        ir('perfil-' + encodeURIComponent(data.cuenta.username));
        mostrarAviso($('vista-perfil'), 'perfil actualizado.', false);
      } catch (err) {
        mostrarAviso($('perfil-editor-box'), 'error de red al guardar el perfil.', true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'guardar';
      }
    });
  }

  // Cambio de contraseña desde el editor de perfil
  if ($('form-cambiar-password')) {
    $('form-cambiar-password').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (!estado.cuenta) return;

      var actual = $('pass-actual').value;
      var nueva = $('pass-nueva').value;
      var confirm = $('pass-nueva-confirm').value;

      if (!actual || !nueva) {
        mostrarAviso($('perfil-editor-box'), 'completa tu contraseña actual y la nueva.', true);
        return;
      }
      if (nueva !== confirm) {
        mostrarAviso($('perfil-editor-box'), 'las contraseñas nuevas no coinciden.', true);
        return;
      }

      var btn = $('btn-cambiar-password');
      btn.disabled = true;
      btn.textContent = 'actualizando...';

      try {
        var res = await fetch('/api/auth/cambiar-password', {
          method: 'POST',
          headers: headersAuth({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            passwordActual: actual,
            nuevaPassword: nueva,
            confirmarPassword: confirm
          })
        });
        var data = await res.json();
        if (!res.ok) {
          mostrarAviso($('perfil-editor-box'), data.error || 'no se pudo cambiar la contraseña.', true);
          return;
        }
        $('form-cambiar-password').reset();
        mostrarAviso($('perfil-editor-box'), data.mensaje || 'contraseña actualizada.', false);
      } catch (err) {
        mostrarAviso($('perfil-editor-box'), 'error de red al cambiar contraseña.', true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'actualizar contraseña';
      }
    });
  }

  if ($('ir-a-responder')) {
    $('ir-a-responder').addEventListener('click', function (e) {
      e.preventDefault();
      $('responder').open = true;
      $('responder').scrollIntoView({ behavior: 'smooth', block: 'center' });
      $('r-comentario').focus({ preventScroll: true });
    });
  }

  // Calendario
  $('cal-anterior').addEventListener('click', function (e) {
    e.preventDefault();
    estado.mes--;
    if (estado.mes < 0) { estado.mes = 11; estado.anio--; }
    renderCalendario(ruta());
  });
  $('cal-siguiente').addEventListener('click', function (e) {
    e.preventDefault();
    estado.mes++;
    if (estado.mes > 11) { estado.mes = 0; estado.anio++; }
    renderCalendario(ruta());
  });
  $('cal-hoy').addEventListener('click', function (e) {
    e.preventDefault();
    var ahora = new Date();
    estado.mes = ahora.getMonth();
    estado.anio = ahora.getFullYear();
    renderCalendario(ruta());
  });

  // Orden de tablones
  Array.prototype.forEach.call(document.querySelectorAll('#orden-tableros a'), function (a) {
    a.addEventListener('click', function (e) {
      e.preventDefault();
      estado.orden = a.getAttribute('data-orden');
      renderTableros(ruta());
    });
  });

  // Selector de tipo de búsqueda
  function seleccionarTipoBusqueda(nuevoTipo) {
    estado.tipoBusqueda = nuevoTipo;
    actualizarTabsBusqueda();
    if ($('q')) $('q').focus();
  }

  if ($('busq-tipo-posteos')) {
    $('busq-tipo-posteos').addEventListener('click', function () { seleccionarTipoBusqueda('posteos'); });
  }
  if ($('busq-tipo-tablones')) {
    $('busq-tipo-tablones').addEventListener('click', function () { seleccionarTipoBusqueda('tablones'); });
  }
  if ($('busq-tipo-usuarios')) {
    $('busq-tipo-usuarios').addEventListener('click', function () { seleccionarTipoBusqueda('usuarios'); });
  }

  $('q').addEventListener('input', function () {
    $('btn-limpiar-q').hidden = !$('q').value.length;
  });

  $('btn-limpiar-q').addEventListener('click', function () {
    limpiarFiltros();
    render();
  });

  $('form-busqueda').addEventListener('submit', function (e) {
    e.preventDefault();
    estado.texto = $('q').value.trim().toLowerCase();
    estado.busquedaEjecutada = true;
    estado.pagina = 1;
    if (estado.tipoBusqueda === 'usuarios') {
      buscarUsuariosEnServidor(estado.texto);
    }
    volverAlListado();
  });

  $('quitar-filtro').addEventListener('click', function (e) {
    e.preventDefault();
    limpiarFiltros();
    render();
  });

  // Sesión y Cuenta Privada
  if ($('toggle-ver-id')) {
    $('toggle-ver-id').addEventListener('click', function (e) {
      e.preventDefault();
      estado.verMiId = !estado.verMiId;
      renderPanelUsuario(ruta());
    });
  }

  if ($('toggle-cuenta-privada')) {
    $('toggle-cuenta-privada').addEventListener('click', async function (e) {
      e.preventDefault();
      var nuevoPrivada = !estado.cuentaPrivada;
      try {
        var res = await fetch('/api/usuario/privacidad', {
          method: 'POST',
          headers: headersAuth({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ cuentaPrivada: nuevoPrivada })
        });
        if (res.ok) {
          estado.cuentaPrivada = nuevoPrivada;
          renderPanelUsuario(ruta());
          await cargarBandejaMP();
          mostrarAviso(
            $('centro'),
            nuevoPrivada
              ? 'cuenta privada: ahora tú eliges qué seguidores aceptas.'
              : 'cuenta pública.',
            false
          );
        }
      } catch (err) {}
    });
  }

  // Controles del Chat dentro de Amigos
  if ($('form-mp-enviar')) {
    $('mp-cerrar-chat').addEventListener('click', function (e) {
      e.preventDefault();
      cerrarChatMP();
    });

    $('mp-eliminar-contacto').addEventListener('click', async function (e) {
      e.preventDefault();
      var btn = $('mp-eliminar-contacto');
      if (btn.dataset.confirmado !== '1') {
        btn.dataset.confirmado = '1';
        btn.textContent = '¿confirmar dejar de seguir?';
        setTimeout(function () {
          if (btn.parentNode) {
            btn.dataset.confirmado = '';
            btn.textContent = 'dejar de seguir';
          }
        }, 3500);
        return;
      }
      btn.dataset.confirmado = '';
      btn.textContent = 'dejar de seguir';
      if (!estado.chatActivo) return;
      await dejarDeSeguirUsuario(estado.chatActivo);
    });

    $('mp-input').addEventListener('input', actualizarContadorMP);

    $('mp-input').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('form-mp-enviar').requestSubmit();
      }
    });

    $('mp-btn-imagen').addEventListener('click', function (e) {
      e.preventDefault();
      $('mp-imagen').click();
    });

    $('mp-imagen').addEventListener('change', function () {
      var archivo = $('mp-imagen').files[0];
      if (!archivo) {
        limpiarImagenMP();
        return;
      }
      if (archivo.size > MAX_IMAGEN_BYTES) {
        mostrarAviso($('mp-chat-box'), 'la imagen pesa demasiado (máximo 5 mb).', true);
        limpiarImagenMP();
        return;
      }
      var reader = new FileReader();
      reader.onload = function (ev) {
        $('mp-preview-thumb').src = ev.target.result;
        $('mp-preview-nombre').textContent = archivo.name;
        $('mp-preview-box').hidden = false;
      };
      reader.readAsDataURL(archivo);
    });

    $('mp-quitar-imagen').addEventListener('click', function (e) {
      e.preventDefault();
      limpiarImagenMP();
    });

    $('form-mp-enviar').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (!estado.chatActivo || enviandoMP) return;

      var txt = $('mp-input').value.trim().slice(0, MAX_MP_CHARS);
      var archivo = $('mp-imagen').files[0];
      if (!txt && !archivo) return;

      if (archivo && archivo.size > MAX_IMAGEN_BYTES) {
        mostrarAviso($('mp-chat-box'), 'la imagen pesa demasiado (máximo 5 mb).', true);
        return;
      }

      enviandoMP = true;
      $('mp-btn-enviar').disabled = true;
      $('mp-btn-enviar').textContent = 'enviando...';

      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = controller ? setTimeout(function () { controller.abort(); }, 15000) : null;

      try {
        var formData = new FormData();
        formData.append('contenido', txt);
        if (archivo) formData.append('imagen', archivo);

        var destino = estado.chatActivo;
        var res = await fetch('/api/mp/chat/' + destino, {
          method: 'POST',
          headers: headersAuth(),
          body: formData,
          signal: controller ? controller.signal : undefined
        });
        var data = await res.json();

        if (!res.ok) {
          mostrarAviso($('mp-chat-box'), data.error || 'no se pudo enviar el mensaje.', true);
          return;
        }

        $('mp-input').value = '';
        actualizarContadorMP();
        limpiarImagenMP();

        if (estado.chatActivo === destino && data && data.id) {
          insertarMensajesEnCaja([data], true);
        }
      } catch (err) {
        mostrarAviso($('mp-chat-box'), 'tardó demasiado o falló la red. intenta de nuevo.', true);
      } finally {
        if (timer) clearTimeout(timer);
        enviandoMP = false;
        $('mp-btn-enviar').disabled = false;
        $('mp-btn-enviar').textContent = 'enviar';
      }
    });
  }

  // Pestañas y previews de formularios de creación / respuesta
  if ($('tab-tipo-post')) {
    $('tab-tipo-post').addEventListener('click', function () { cambiarModoCreacion('post'); });
  }
  if ($('tab-tipo-bitacora')) {
    $('tab-tipo-bitacora').addEventListener('click', function () { cambiarModoCreacion('bitacora'); });
  }
  if ($('tab-tipo-tablero')) {
    $('tab-tipo-tablero').addEventListener('click', function () {
      if (!esCuentaRegistrada()) {
        mostrarAviso($('crear'), 'debes iniciar sesión con una cuenta verificada para crear tablones.', true);
        return;
      }
      cambiarModoCreacion('tablero');
    });
  }
  if ($('contenido')) {
    $('contenido').addEventListener('input', function () {
      $('crear-contador').textContent = $('contenido').value.length + ' / ' + $('contenido').maxLength;
    });
  }
  if ($('b-contenido')) {
    $('b-contenido').addEventListener('input', function () {
      $('b-contador').textContent = $('b-contenido').value.length + ' / 5000';
    });
  }

  configurarPreviewArchivo('crear', $('thumbnail'), $('crear-preview-box'), $('crear-preview-img'), $('crear-quitar-img'), $('crear'));
  configurarPreviewArchivo('r', $('r-imagen'), $('r-preview-box'), $('r-preview-img'), $('r-quitar-img'), $('responder'));
  configurarPreviewArchivo('b', $('b-imagen'), $('b-preview-box'), $('b-preview-img'), $('b-quitar-img'), $('continuar-bitacora'));

  // Crear post, blog o tablón
  $('form-crear').addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.target;
    var r = ruta();
    var tipo = $('input-tipo').value;
    var nombre = f.elements.nombre.value.trim() || 'anónimo';
    var titulo = f.elements.titulo.value.trim();
    var contenido = f.elements.contenido.value.trim();
    var archivo = f.elements.thumbnail.files[0];
    if (!titulo || !contenido) return;

    if (tipo === 'tablero' && existeTablero(titulo)) {
      f.elements.titulo.setCustomValidity('ya existe un tablón con ese nombre');
      f.elements.titulo.reportValidity();
      return;
    }

    if (archivo && archivo.size > MAX_IMAGEN_BYTES) {
      mostrarAviso($('crear'), 'la imagen pesa demasiado (máximo 5 mb).', true);
      return;
    }

    var btnSubmit = $('btn-publicar');
    btnSubmit.disabled = true;
    btnSubmit.textContent = 'publicando...';

    try {
      var formData = new FormData();
      formData.append('nombre', nombre);
      formData.append('titulo', titulo);
      formData.append('contenido', contenido);
      if (archivo) formData.append('thumbnail', archivo);
      if (tipo === 'post' && r.vista === 'tablero' && r.tablero) {
        formData.append('tablero', String(r.tablero));
      }
      if (tipo === 'bitacora') {
        formData.append('tipo', 'bitacora');
        formData.append('permite_comentarios', $('bitacora-permite-comentarios').checked ? '1' : '0');
      }

      var endpoint = tipo === 'tablero' ? '/api/tableros' : '/api/posts';
      var res = await fetch(endpoint, {
        method: 'POST',
        headers: headersAuth(),
        body: formData
      });
      var data = await res.json();

      if (!res.ok) {
        mostrarAviso($('crear'), data.error || 'no se pudo publicar.', true);
        return;
      }

      f.reset();
      if ($('bitacora-permite-comentarios')) $('bitacora-permite-comentarios').checked = true;
      limpiarPreviewArchivo('crear');
      $('details-crear').open = false;
      limpiarFiltros();

      if (tipo === 'tablero') {
        datos.tableros.unshift(data);
        ir('tablon-' + data.no);
      } else {
        datos.posts.unshift(data);
        render();
      }
    } catch (err) {
      mostrarAviso($('crear'), 'error de red al publicar.', true);
    } finally {
      btnSubmit.disabled = false;
      btnSubmit.textContent = tipo === 'tablero'
        ? 'crear tablón'
        : tipo === 'bitacora'
          ? 'publicar blog'
          : 'publicar post';
    }
  });

  // Responder a un hilo
  $('form-responder').addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.target;
    var r = ruta();
    if (r.vista !== 'hilo') return;
    var comentario = f.elements.comentario.value.trim();
    if (!comentario) return;
    var nombre = f.elements.nombre.value.trim() || 'anónimo';
    var archivo = f.elements.imagen.files[0];

    if (archivo && archivo.size > MAX_IMAGEN_BYTES) {
      mostrarAviso($('responder'), 'la imagen pesa demasiado (máximo 5 mb).', true);
      return;
    }

    var btnSubmit = $('btn-responder');
    btnSubmit.disabled = true;
    btnSubmit.textContent = 'enviando...';

    try {
      var formData = new FormData();
      formData.append('nombre', nombre);
      formData.append('comentario', comentario);
      if (archivo) formData.append('imagen', archivo);
      if (estado.respondiendoA) formData.append('padre', estado.respondiendoA);

      var res = await fetch('/api/posts/' + r.post.no + '/respuestas', {
        method: 'POST',
        headers: headersAuth(),
        body: formData
      });
      var data = await res.json();

      if (!res.ok) {
        mostrarAviso($('responder'), data.error || 'no se pudo enviar la respuesta.', true);
        return;
      }

      var p = buscarPost(r.post.no);
      if (p) {
        p.respuestas.push(data);
        p.bump = data.fecha;
      }
      f.reset();
      limpiarPreviewArchivo('r');
      estado.respondiendoA = null;
      render();

      setTimeout(function () {
        var nodoNuevo = $('r-' + data.no);
        if (nodoNuevo) nodoNuevo.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    } catch (err) {
      mostrarAviso($('responder'), 'error de red al responder.', true);
    } finally {
      btnSubmit.disabled = false;
      btnSubmit.textContent = 'enviar respuesta';
    }
  });

  // Agregar nueva entrega a un blog (solo el creador)
  if ($('form-continuar-bitacora')) {
    $('form-continuar-bitacora').addEventListener('submit', async function (e) {
      e.preventDefault();
      var r = ruta();
      if (r.vista !== 'hilo' || r.post.tipo !== 'bitacora') return;

      var contenido = $('b-contenido').value.trim();
      var archivo = $('b-imagen').files[0];
      if (!contenido && !archivo) {
        mostrarAviso($('continuar-bitacora'), 'escribe texto o adjunta una imagen para continuar el blog.', true);
        return;
      }
      if (archivo && archivo.size > MAX_IMAGEN_BYTES) {
        mostrarAviso($('continuar-bitacora'), 'la imagen pesa demasiado (máximo 5 mb).', true);
        return;
      }

      var btn = $('btn-continuar-bitacora');
      btn.disabled = true;
      btn.textContent = 'publicando...';

      try {
        var fd = new FormData();
        fd.append('contenido', contenido);
        if (archivo) fd.append('imagen', archivo);

        var res = await fetch('/api/bitacoras/' + r.post.no + '/entregas', {
          method: 'POST',
          headers: headersAuth(),
          body: fd
        });
        var data = await res.json();
        if (!res.ok) {
          mostrarAviso($('continuar-bitacora'), data.error || 'no se pudo publicar la continuación.', true);
          return;
        }

        var p = buscarPost(r.post.no);
        if (p) {
          if (!p.entregas) p.entregas = [];
          p.entregas.push(data);
          p.bump = data.fecha;
        }
        $('form-continuar-bitacora').reset();
        $('b-contador').textContent = '0 / 5000';
        limpiarPreviewArchivo('b');
        render();
      } catch (err) {
        mostrarAviso($('continuar-bitacora'), 'error de red al continuar el blog.', true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'publicar continuación';
      }
    });
  }

  $('cancelar-respuesta').addEventListener('click', function (e) {
    e.preventDefault();
    estado.respondiendoA = null;
    actualizarIndicador();
  });

  $('titulo').addEventListener('input', function () {
    $('titulo').setCustomValidity('');
  });

  // Inicio
  cargarDatosDesdeServidor(false);
  setInterval(cargarBandejaMP, 10000);
})();
