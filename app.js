/* =====================================================
   DAITHONA - app.js (Completo)
   Pestaña dedicada de Chats, Privacidad, Admin y Hora Corta
   ===================================================== */
(function () {
  'use strict';

  var POR_PAGINA = 10;
  var MAX_TABLEROS = 15;
  var MAX_IMAGEN_BYTES = 2 * 1024 * 1024; // 2 MB
  var MAX_MP_CHARS = 500;
  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
               'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

  function obtenerTokenUsuario() {
    var t = localStorage.getItem('daithona_token');
    if (!t || t.length < 16) {
      t = 'tk_' + Date.now() + '_' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      localStorage.setItem('daithona_token', t);
    }
    return t;
  }

  var USER_TOKEN = obtenerTokenUsuario();
  var adminKey = sessionStorage.getItem('daithona_admin_key') || '';

  var hoy = new Date();
  var estado = {
    respondiendoA: null,
    orden: 'populares',
    fecha: null,
    texto: '',
    pagina: 1,
    mes: hoy.getMonth(),
    anio: hoy.getFullYear(),
    cargando: true,
    miId: null,
    verMiId: false,
    ocultarMp: false,
    chatActivo: null,
    chatTitulo: '',
    pendientes: [],
    contactos: []
  };

  var ambitoPrevio;
  var hiloActual;
  var datos = { posts: [], tableros: [] };
  var intervaloChat = null;
  var solicitudChatSeq = 0;
  var ultimoMsgIdChat = 0;
  var refrescandoChat = false;
  var enviandoMP = false;

  function headersAuth(extra) {
    var h = Object.assign({ 'x-user-token': USER_TOKEN }, extra || {});
    if (adminKey) h['x-admin-key'] = adminKey;
    return h;
  }

  /* ---------- Comunicación con la API ---------- */
  async function cargarDatosDesdeServidor(silencioso) {
    if (!silencioso) {
      estado.cargando = true;
      render();
    }
    try {
      var res = await fetch('/api/datos', { headers: headersAuth() });
      if (!res.ok) throw new Error('Error al obtener datos');
      var json = await res.json();
      datos.tableros = json.tableros || [];
      datos.posts = json.posts || [];
    } catch (e) {
      if (!silencioso) {
        mostrarAviso($('feed'), 'no se pudo conectar con el servidor. recarga la página.', true);
      }
    } finally {
      estado.cargando = false;
      render();
    }
    if (!silencioso) cargarBandejaMP();
  }

  async function cargarBandejaMP() {
    try {
      var res = await fetch('/api/mp/bandeja', { headers: headersAuth() });
      if (!res.ok) return;
      var json = await res.json();
      estado.miId = json.miId;
      estado.ocultarMp = Boolean(json.ocultarMp);
      estado.pendientes = json.pendientes || [];
      estado.contactos = json.contactos || [];

      if (estado.chatActivo) {
        var sigueActivo = estado.contactos.some(function (c) { return c.otro_id === estado.chatActivo; });
        if (!sigueActivo) {
          cerrarChatMP();
        }
      }

      renderPanelUsuario(ruta());
      if (ruta().vista === 'chats') {
        renderPanelMP();
      }
    } catch (e) {}
  }

  function mostrarAviso(contenedor, mensaje, esError) {
    if (!contenedor) return;
    var previo = contenedor.querySelector('.aviso-sistema');
    if (previo) previo.remove();
    var p = el('p', { clase: 'aviso-sistema', texto: mensaje });
    p.style.padding = '8px 12px';
    p.style.margin = '8px 12px';
    p.style.borderRadius = '3px';
    p.style.background = esError ? 'rgba(232, 69, 139, 0.15)' : 'rgba(255, 255, 255, 0.85)';
    p.style.border = esError ? '1px solid #e8458b' : '1px solid #2f8de4';
    p.style.color = esError ? '#b01c5c' : '#1d4f99';
    contenedor.prepend(p);
    setTimeout(function () { if (p.parentNode) p.remove(); }, 5000);
  }

  function buscarPost(no) {
    return datos.posts.filter(function (p) { return p.no === no; })[0];
  }
  function buscarTablero(no) {
    return datos.tableros.filter(function (t) { return t.no === no; })[0];
  }
  function normalizar(txt) { return txt.trim().replace(/\s+/g, ' ').toLowerCase(); }
  function existeTablero(titulo) {
    var n = normalizar(titulo);
    return datos.tableros.some(function (t) { return normalizar(t.titulo) === n; });
  }
  function actividad(t) {
    var n = 0;
    postsDe(t.no).forEach(function (p) { n += 1 + p.respuestas.length; });
    return n;
  }
  function postsDe(tablero) {
    return datos.posts.filter(function (p) { return p.tablero === tablero; });
  }

  /* ---------- Utilidades ---------- */
  function $(id) { return document.getElementById(id); }

  function el(tag, props, hijos) {
    var e = document.createElement(tag);
    props = props || {};
    for (var k in props) {
      if (k === 'texto') e.textContent = props[k];
      else if (k === 'clase') e.className = props[k];
      else e.setAttribute(k, props[k]);
    }
    (hijos || []).forEach(function (h) {
      e.appendChild(typeof h === 'string' ? document.createTextNode(h) : h);
    });
    return e;
  }

  function dosD(n) { return (n < 10 ? '0' : '') + n; }
  function claveDe(d) { return d.getFullYear() + '-' + dosD(d.getMonth() + 1) + '-' + dosD(d.getDate()); }
  function claveDia(iso) { return claveDe(new Date(iso)); }

  // Solo muestra la hora (HH:MM)
  function formatoFecha(iso) {
    var d = new Date(iso);
    return dosD(d.getHours()) + ':' + dosD(d.getMinutes());
  }

  /* ---------- Rutas ---------- */
  function ruta() {
    var h = location.hash.replace('#', ''), m;
    if (h === 'chats') {
      return { vista: 'chats', tablero: null };
    }
    if ((m = /^hilo-(\d+)$/.exec(h))) {
      var p = buscarPost(+m[1]);
      if (p) return { vista: 'hilo', post: p, tablero: p.tablero };
    }
    if ((m = /^tablero-(\d+)$/.exec(h))) {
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
    if (r.vista === 'hilo') ir(r.tablero ? 'tablero-' + r.tablero : '');
    else if (r.vista === 'chats') ir('');
    else render();
  }

  function limpiarFiltros() {
    estado.fecha = null;
    estado.texto = '';
    estado.pagina = 1;
    $('q').value = '';
  }

  /* ---------- Acciones de Borrado y Solicitud MP ---------- */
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
      } else {
        var p = buscarPost(postPadreNo);
        if (p) p.respuestas = p.respuestas.filter(function (r) { return r.no !== no; });
        render();
      }
    } catch (e) {
      mostrarAviso($('centro'), 'error de red al borrar.', true);
    }
  }

  async function enviarSolicitudMP(tipo, no) {
    var miNombre = ($('nombre') && $('nombre').value.trim()) ||
                   ($('r-nombre') && $('r-nombre').value.trim()) || 'anónimo';
    try {
      var res = await fetch('/api/mp/solicitar', {
        method: 'POST',
        headers: headersAuth({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ tipo: tipo, no: no, miNombre: miNombre })
      });
      var data = await res.json();
      mostrarAviso($('centro'), data.mensaje || data.error, !res.ok);
      cargarBandejaMP();
    } catch (e) {
      mostrarAviso($('centro'), 'error al enviar solicitud.', true);
    }
  }

  /* ---------- Dibujar Metadatos (SIN IDs públicos y solo hora) ---------- */
  function meta(item, no, tipoItem, postPadreNo) {
    var partes = [
      'por ',
      el('strong', { texto: item.nombre }),
      ' · ' + formatoFecha(item.fecha) + ' · no.' + no
    ];

    if (item.permite_mp && tipoItem) {
      var btnCon = el('a', { href: '#', clase: 'btn-conectar', texto: '[ + mp ]' });
      btnCon.addEventListener('click', function (e) {
        e.preventDefault();
        enviarSolicitudMP(tipoItem, no);
      });
      partes.push(btnCon);
    }

    var puedeBorrar = Boolean(adminKey) || Boolean(item.es_mio);
    if (puedeBorrar && tipoItem) {
      var btnDel = el('a', { href: '#', clase: 'btn-borrar', texto: '[ borrar ]' });
      btnDel.addEventListener('click', function (e) {
        e.preventDefault();
        if (btnDel.dataset.confirmado === '1') {
          borrarItem(tipoItem, no, postPadreNo);
        } else {
          btnDel.dataset.confirmado = '1';
          btnDel.textContent = '[ ¿seguro? clic de nuevo ]';
          setTimeout(function () {
            if (btnDel.parentNode) {
              btnDel.dataset.confirmado = '';
              btnDel.textContent = '[ borrar ]';
            }
          }, 3500);
        }
      });
      partes.push(btnDel);
    }

    return el('p', { clase: 'post-meta' }, partes);
  }

  function render() {
    var r = ruta();
    if (r.tablero !== ambitoPrevio) { limpiarFiltros(); ambitoPrevio = r.tablero; }
    var enChats = r.vista === 'chats';
    var enHilo = r.vista === 'hilo';

    renderTableros(r);
    renderCalendario(r);
    renderInfoTablero(r);
    renderPanelUsuario(r);

    $('vista-chats').hidden = !enChats;
    $('hilo').hidden = enChats || !enHilo;
    $('crear').hidden = enChats || enHilo;
    $('feed').hidden = enChats || enHilo;

    if (enChats) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
      renderPanelMP();
    } else if (enHilo) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
      renderHilo(r);
    } else {
      renderFeed(r);
      renderFiltro();
    }
  }

  function renderPanelUsuario(r) {
    r = r || ruta();
    if ($('mi-id-texto')) {
      if (!estado.miId) $('mi-id-texto').textContent = '•••••';
      else $('mi-id-texto').textContent = estado.verMiId ? '#' + estado.miId : '•••••';
    }
    if ($('toggle-ver-id')) {
      $('toggle-ver-id').textContent = estado.verMiId ? '[ ocultar ]' : '[ ver ]';
    }
    if ($('link-chats')) {
      var pend = estado.pendientes.length;
      $('link-chats').textContent = pend > 0 ? '[ chats (' + pend + ') ]' : '[ chats ]';
      $('link-chats').className = r.vista === 'chats' ? 'activo' : '';
    }
    if ($('toggle-privacidad')) {
      $('toggle-privacidad').textContent = estado.ocultarMp
        ? '[ privacidad: oculta ]'
        : '[ privacidad: visible ]';
    }

    var est = $('estado-admin');
    if (!est) return;
    est.innerHTML = '';
    if (adminKey) {
      est.appendChild(el('strong', { texto: 'admin activo ' }));
      var salir = el('a', { href: '#', texto: '[ salir ]' });
      salir.addEventListener('click', function (e) {
        e.preventDefault();
        adminKey = '';
        sessionStorage.removeItem('daithona_admin_key');
        render();
      });
      est.appendChild(salir);
    } else {
      var entrar = el('a', { href: '#', texto: '[ entrar como admin ]' });
      entrar.addEventListener('click', function (e) {
        e.preventDefault();
        $('form-admin').hidden = false;
        $('admin-pass').focus();
      });
      est.appendChild(entrar);
    }
  }

  function renderPanelMP() {
    var solDiv = $('mp-solicitudes');
    var conDiv = $('mp-contactos');
    if (!solDiv || !conDiv) return;

    solDiv.innerHTML = '';
    if (estado.pendientes.length) {
      solDiv.appendChild(el('p', { clase: 'mp-subtitulo', texto: 'solicitudes pendientes (' + estado.pendientes.length + '):' }));
      estado.pendientes.forEach(function (s) {
        var btnOk = el('a', { href: '#', texto: '[ aceptar ]' });
        btnOk.addEventListener('click', async function (e) {
          e.preventDefault();
          await fetch('/api/mp/solicitudes/' + s.id + '/responder', {
            method: 'POST',
            headers: headersAuth({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ accion: 'aceptar' })
          });
          cargarBandejaMP();
        });

        var btnNo = el('a', { href: '#', clase: 'btn-borrar', texto: '[ rechazar ]' });
        btnNo.addEventListener('click', async function (e) {
          e.preventDefault();
          await fetch('/api/mp/solicitudes/' + s.id + '/responder', {
            method: 'POST',
            headers: headersAuth({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ accion: 'rechazar' })
          });
          cargarBandejaMP();
        });

        solDiv.appendChild(el('div', { clase: 'mp-item' }, [
          el('span', { texto: 'solicitud de ' + s.de_nombre + ' · ' }),
          btnOk, ' ', btnNo
        ]));
      });
      solDiv.appendChild(el('hr'));
    }

    conDiv.innerHTML = '';
    if (!estado.contactos.length) {
      conDiv.appendChild(el('p', { clase: 'vacio', texto: 'todavía no tienes chats activos. haz clic en [ + mp ] junto a un usuario en el foro para enviar solicitud.' }));
    } else {
      conDiv.appendChild(el('p', { clase: 'mp-subtitulo', texto: 'tus chats activos:' }));
      var lista = el('div', { clase: 'mp-lista-chats' });
      estado.contactos.forEach(function (c) {
        var a = el('a', { href: '#', texto: c.etiqueta });
        if (estado.chatActivo === c.otro_id) a.style.fontWeight = 'bold';
        a.addEventListener('click', function (e) {
          e.preventDefault();
          abrirChatMP(c.otro_id, c.etiqueta);
        });
        lista.appendChild(el('div', { clase: 'mp-item' }, [a]));
      });
      conDiv.appendChild(lista);
    }
  }

  /* ---------- Chat Privado en la Pestaña #chats ---------- */
  function limpiarImagenMP() {
    if ($('mp-imagen')) $('mp-imagen').value = '';
    if ($('mp-preview-box')) $('mp-preview-box').hidden = true;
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
    if (ruta().vista === 'chats') renderPanelMP();
  }

  async function abrirChatMP(otroId, etiqueta) {
    solicitudChatSeq++;
    estado.chatActivo = otroId;
    estado.chatTitulo = etiqueta;
    ultimoMsgIdChat = 0;
    refrescandoChat = false;

    $('mp-chat-box').hidden = false;
    $('mp-chat-titulo').textContent = 'chat privado · ' + etiqueta;
    $('mp-chat-mensajes').innerHTML = '<p class="vacio">cargando mensajes...</p>';
    $('mp-input').value = '';
    actualizarContadorMP();
    limpiarImagenMP();
    renderPanelMP();

    await refrescarMensajesChat(true);

    if (intervaloChat) clearInterval(intervaloChat);
    intervaloChat = setInterval(function () {
      if (estado.chatActivo && ruta().vista === 'chats') {
        refrescarMensajesChat(false);
      }
    }, 3500);
  }

  function crearNodoMensajeMP(m) {
    var hijos = [
      el('span', { clase: 'mp-msg-autor', texto: (m.es_mio ? 'tú' : 'contacto') + ' · ' + formatoFecha(m.fecha) })
    ];
    if (m.contenido) {
      hijos.push(document.createTextNode(m.contenido));
    }
    if (m.imagen) {
      var img = el('img', { src: m.imagen, alt: 'imagen adjunta', class: 'mp-msg-img' });
      img.addEventListener('click', function () {
        var w = window.open();
        if (w) {
          w.document.write('<img src="' + m.imagen + '" style="max-width:100%;height:auto;">');
        }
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
      caja.appendChild(el('p', { clase: 'vacio', texto: 'no hay mensajes aún. ¡di hola!' }));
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
    if (!datos.tableros.length) {
      ul.appendChild(el('li', { clase: 'vacio', texto: 'sin tableros todavía.' }));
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
      var a = el('a', { href: '#tablero-' + t.no, texto: t.titulo });
      if (r.tablero === t.no) a.className = 'activo';
      ul.appendChild(el('li', {}, [a]));
    });
  }

  function renderInfoTablero(r) {
    var c = $('info-tablero');
    c.hidden = r.vista !== 'tablero';
    if (c.hidden) return;
    var t = r.tableroObj;
    c.innerHTML = '';
    var cuerpo = el('div', { clase: 'cuerpo' });
    if (t.thumb) cuerpo.appendChild(el('img', { src: t.thumb, alt: '', clase: 'tablero-banner' }));
    cuerpo.appendChild(el('h2', { texto: t.titulo }));
    cuerpo.appendChild(meta(t, t.no, 'tablero'));
    cuerpo.appendChild(el('p', { clase: 'contenido', texto: t.descripcion }));
    cuerpo.appendChild(el('p', {}, [el('a', { href: '#', texto: '< ir al foro libre' })]));
    c.appendChild(cuerpo);
  }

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

  function articuloPost(p) {
    var n = p.respuestas.length;
    var resumen = p.contenido.length > 220 ? p.contenido.slice(0, 220) + '…' : p.contenido;
    var art = el('article', { clase: 'post', id: 'post-' + p.no });
    if (p.thumb) {
      art.appendChild(el('a', { href: '#hilo-' + p.no, clase: 'post-thumb' },
        [el('img', { src: p.thumb, alt: p.titulo })]));
    }
    art.appendChild(el('div', { clase: 'post-info' }, [
      el('h3', {}, [el('a', { href: '#hilo-' + p.no, texto: p.titulo })]),
      meta(p, p.no, 'post'),
      el('p', { clase: 'post-resumen contenido', texto: resumen }),
      el('p', {}, [
        el('a', { href: '#hilo-' + p.no, texto: '[ responder ]' }),
        el('span', { clase: 'post-respuestas', texto: n + (n === 1 ? ' respuesta' : ' respuestas') })
      ])
    ]));
    return art;
  }

  function tablerosEncontrados() {
    if (!estado.texto) return [];
    return datos.tableros.filter(function (t) {
      if (estado.fecha && claveDia(t.fecha) !== estado.fecha) return false;
      return (t.titulo + ' ' + t.descripcion + ' ' + t.nombre).toLowerCase().indexOf(estado.texto) >= 0;
    });
  }

  function renderTablerosEncontrados(tabs, hayPosts) {
    var c = $('resultados-tableros');
    c.innerHTML = '';
    if (!tabs.length) return;
    c.appendChild(el('h3', { clase: 'sub-titulo', texto: 'tableros encontrados' }));
    tabs.forEach(function (t) {
      var n = postsDe(t.no).length;
      var desc = t.descripcion.length > 120 ? t.descripcion.slice(0, 120) + '…' : t.descripcion;
      c.appendChild(el('div', { clase: 'tablero-resultado' }, [
        el('a', { href: '#tablero-' + t.no, texto: t.titulo }),
        el('span', { clase: 'post-respuestas', texto: n + (n === 1 ? ' post' : ' posts') }),
        el('p', { clase: 'contenido', texto: desc })
      ]));
    });
    if (hayPosts) c.appendChild(el('h3', { clase: 'sub-titulo', texto: 'posts' }));
    else c.appendChild(el('hr'));
  }

  function renderFeed(r) {
    $('feed-titulo').textContent = r.vista === 'tablero' ? 'posts del tablero' : 'posts recientes';
    var cont = $('lista-posts');
    cont.innerHTML = '';

    if (estado.cargando) {
      cont.appendChild(el('p', { clase: 'vacio', texto: 'cargando publicaciones...' }));
      $('paginacion').hidden = true;
      return;
    }

    var lista = postsDe(r.tablero).filter(function (p) {
      if (estado.fecha && claveDia(p.fecha) !== estado.fecha) return false;
      if (estado.texto) {
        var h = (p.titulo + ' ' + p.contenido + ' ' + p.nombre).toLowerCase();
        if (h.indexOf(estado.texto) < 0) return false;
      }
      return true;
    }).sort(function (a, b) { return a.bump < b.bump ? 1 : (a.bump > b.bump ? -1 : 0); });

    var tabs = tablerosEncontrados();
    renderTablerosEncontrados(tabs, lista.length > 0);

    if (!lista.length) {
      if (!tabs.length) {
        var filtrado = estado.fecha || estado.texto;
        cont.appendChild(el('p', { clase: 'vacio',
          texto: filtrado ? 'no hay posts ni tableros con ese filtro.' : 'todavía no hay posts. ¡crea el primero!' }));
      }
    } else {
      var inicio = (estado.pagina - 1) * POR_PAGINA;
      lista.slice(inicio, inicio + POR_PAGINA).forEach(function (p, i) {
        if (i > 0) cont.appendChild(el('hr'));
        cont.appendChild(articuloPost(p));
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
    if (estado.pagina > 1) nav.appendChild(enlace('[< anterior]', estado.pagina - 1));
    for (var i = 1; i <= paginas; i++) {
      nav.appendChild(i === estado.pagina ? el('strong', { texto: '[' + i + ']' }) : enlace('[' + i + ']', i));
    }
    if (estado.pagina < paginas) nav.appendChild(enlace('[siguiente >]', estado.pagina + 1));
  }

  function renderFiltro() {
    var partes = [];
    if (estado.fecha) {
      var f = estado.fecha.split('-');
      partes.push('día: ' + f[2] + '/' + f[1] + '/' + f[0]);
    }
    if (estado.texto) partes.push('búsqueda: «' + estado.texto + '»');
    $('filtro').hidden = !partes.length;
    $('filtro-texto').textContent = partes.join(' · ');
  }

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
    $('volver').setAttribute('href', p.tablero ? '#tablero-' + p.tablero : '#');

    if (hiloActual !== p.no) {
      hiloActual = p.no;
      estado.respondiendoA = null;
      $('form-responder').reset();
      window.scrollTo(0, 0);
    }

    var cont = $('hilo-post');
    cont.innerHTML = '';
    var art = el('article', { clase: 'post post-completo' });
    if (p.thumb) {
      art.appendChild(el('div', { clase: 'post-thumb' }, [el('img', { src: p.thumb, alt: p.titulo })]));
    }
    art.appendChild(el('div', { clase: 'post-info' }, [
      el('h3', { texto: p.titulo }),
      meta(p, p.no, 'post'),
      el('p', { clase: 'contenido', texto: p.contenido })
    ]));
    cont.appendChild(art);

    var resp = $('hilo-respuestas');
    resp.innerHTML = '';
    function crearRespuesta(x, esPrincipal) {
      var d = el('div', { clase: 'respuesta', id: 'r-' + x.no }, [
        meta(x, x.no, 'respuesta', p.no)
      ]);
      if (x.imagen) d.appendChild(el('img', { src: x.imagen, alt: '' }));
      d.appendChild(el('p', { clase: 'contenido', texto: x.contenido }));
      if (esPrincipal) {
        var a = el('a', { href: '#', texto: '[ responder ]' });
        a.addEventListener('click', function (e) { e.preventDefault(); responderA(x.no); });
        d.appendChild(el('p', { clase: 'acciones' }, [a]));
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

  /* ---------- Eventos ---------- */
  window.addEventListener('hashchange', function () {
    estado.pagina = 1;
    render();
  });

  $('logo').addEventListener('click', function (e) {
    e.preventDefault();
    limpiarFiltros();
    ir('');
  });

  if ($('volver-desde-chats')) {
    $('volver-desde-chats').addEventListener('click', function (e) {
      e.preventDefault();
      ir('');
    });
  }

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

  Array.prototype.forEach.call(document.querySelectorAll('#orden-tableros a'), function (a) {
    a.addEventListener('click', function (e) {
      e.preventDefault();
      estado.orden = a.getAttribute('data-orden');
      renderTableros(ruta());
    });
  });

  $('form-busqueda').addEventListener('submit', function (e) {
    e.preventDefault();
    estado.texto = $('q').value.trim().toLowerCase();
    estado.pagina = 1;
    volverAlListado();
  });

  $('quitar-filtro').addEventListener('click', function (e) {
    e.preventDefault();
    limpiarFiltros();
    render();
  });

  if ($('toggle-ver-id')) {
    $('toggle-ver-id').addEventListener('click', function (e) {
      e.preventDefault();
      estado.verMiId = !estado.verMiId;
      renderPanelUsuario(ruta());
    });
  }

  if ($('toggle-privacidad')) {
    $('toggle-privacidad').addEventListener('click', async function (e) {
      e.preventDefault();
      var nuevoEstado = !estado.ocultarMp;
      try {
        var res = await fetch('/api/usuario/privacidad', {
          method: 'POST',
          headers: headersAuth({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ ocultar: nuevoEstado })
        });
        if (res.ok) {
          estado.ocultarMp = nuevoEstado;
          renderPanelUsuario(ruta());
          mostrarAviso(
            $('centro'),
            nuevoEstado
              ? 'privacidad activada: nadie podrá enviarte solicitudes de chat.'
              : 'privacidad desactivada: otros usuarios pueden enviarte solicitudes mp.',
            false
          );
        }
      } catch (err) {}
    });
  }

  if ($('form-admin')) {
    $('cancelar-admin').addEventListener('click', function (e) {
      e.preventDefault();
      $('form-admin').hidden = true;
    });

    $('form-admin').addEventListener('submit', async function (e) {
      e.preventDefault();
      var clave = $('admin-pass').value;
      var res = await fetch('/api/admin/verificar', {
        method: 'POST',
        headers: { 'x-admin-key': clave }
      });
      if (res.ok) {
        adminKey = clave;
        sessionStorage.setItem('daithona_admin_key', clave);
        $('form-admin').hidden = true;
        $('admin-pass').value = '';
        render();
      } else {
        mostrarAviso($('panel-usuario'), 'clave incorrecta.', true);
      }
    });
  }

  // Controles del Chat Privado (MP)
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
        btn.textContent = '[ ¿eliminar? clic de nuevo ]';
        setTimeout(function () {
          if (btn.parentNode) {
            btn.dataset.confirmado = '';
            btn.textContent = '[ eliminar contacto ]';
          }
        }, 3500);
        return;
      }
      btn.dataset.confirmado = '';
      btn.textContent = '[ eliminar contacto ]';
      if (!estado.chatActivo) return;
      await fetch('/api/mp/contacto/' + estado.chatActivo, {
        method: 'DELETE',
        headers: headersAuth()
      });
      cerrarChatMP();
      cargarBandejaMP();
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
        mostrarAviso($('mp-chat-box'), 'la imagen pesa demasiado (máximo 2 mb).', true);
        limpiarImagenMP();
        return;
      }
      $('mp-preview-nombre').textContent = 'imagen: ' + archivo.name;
      $('mp-preview-box').hidden = false;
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
        mostrarAviso($('mp-chat-box'), 'la imagen pesa demasiado (máximo 2 mb).', true);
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

  // Crear post o tablero
  $('form-crear').addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.target;
    var tipo = f.elements.tipo.value;
    var nombre = f.elements.nombre.value.trim() || 'anónimo';
    var titulo = f.elements.titulo.value.trim();
    var contenido = f.elements.contenido.value.trim();
    var archivo = f.elements.thumbnail.files[0];
    if (!titulo || !contenido) return;

    if (tipo === 'tablero' && existeTablero(titulo)) {
      f.elements.titulo.setCustomValidity('ya existe un tablero con ese nombre');
      f.elements.titulo.reportValidity();
      return;
    }

    if (archivo && archivo.size > MAX_IMAGEN_BYTES) {
      mostrarAviso($('crear'), 'la imagen pesa demasiado (máximo 2 mb).', true);
      return;
    }

    var btnSubmit = f.querySelector('button[type="submit"]');
    btnSubmit.disabled = true;
    btnSubmit.textContent = 'publicando...';

    try {
      var r = ruta();
      var formData = new FormData();
      formData.append('nombre', nombre);
      formData.append('titulo', titulo);
      formData.append('contenido', contenido);
      if (archivo) formData.append('thumbnail', archivo);
      if (tipo === 'post' && r.tablero) formData.append('tablero', r.tablero);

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

      if (tipo === 'tablero') {
        datos.tableros.unshift(data);
        f.reset();
        $('crear').querySelector('details').open = false;
        limpiarFiltros();
        ir('tablero-' + data.no);
      } else {
        datos.posts.unshift(data);
        f.reset();
        $('crear').querySelector('details').open = false;
        limpiarFiltros();
        render();
      }
    } catch (err) {
      mostrarAviso($('crear'), 'error de red al publicar.', true);
    } finally {
      btnSubmit.disabled = false;
      btnSubmit.textContent = 'publicar';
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
      mostrarAviso($('responder'), 'la imagen pesa demasiado (máximo 2 mb).', true);
      return;
    }

    var btnSubmit = f.querySelector('button[type="submit"]');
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
      estado.respondiendoA = null;
      render();
    } catch (err) {
      mostrarAviso($('responder'), 'error de red al responder.', true);
    } finally {
      btnSubmit.disabled = false;
      btnSubmit.textContent = 'responder';
    }
  });

  $('cancelar-respuesta').addEventListener('click', function (e) {
    e.preventDefault();
    estado.respondiendoA = null;
    actualizarIndicador();
  });

  function limpiarValidez() { $('titulo').setCustomValidity(''); }
  $('titulo').addEventListener('input', limpiarValidez);
  Array.prototype.forEach.call($('form-crear').elements.tipo, function (rb) {
    rb.addEventListener('change', limpiarValidez);
  });

  cargarDatosDesdeServidor(false);
  setInterval(cargarBandejaMP, 10000);
})();
