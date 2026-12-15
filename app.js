/* =====================================================
   DAITHONA - public/app.js
   Conectado al backend Node.js + Express + SQLite (/api)
   ===================================================== */
(function () {
  'use strict';

  var POR_PAGINA = 10;
  var MAX_TABLEROS = 15;
  var MAX_IMAGEN_BYTES = 2 * 1024 * 1024; // 2 MB
  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
               'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

  var hoy = new Date();
  var estado = {
    respondiendoA: null,
    orden: 'populares',
    fecha: null,
    texto: '',
    pagina: 1,
    mes: hoy.getMonth(),
    anio: hoy.getFullYear(),
    cargando: true
  };
  var ambitoPrevio;
  var hiloActual;
  var datos = { posts: [], tableros: [] };

  /* ---------- Comunicación con la API ---------- */
  async function cargarDatosDesdeServidor() {
    estado.cargando = true;
    render();
    try {
      var res = await fetch('/api/datos');
      if (!res.ok) throw new Error('Error al obtener datos');
      var json = await res.json();
      datos.tableros = json.tableros || [];
      datos.posts = json.posts || [];
    } catch (e) {
      mostrarAviso($('feed'), 'no se pudo conectar con el servidor. recarga la página.', true);
    } finally {
      estado.cargando = false;
      render();
    }
  }

  function mostrarAviso(contenedor, mensaje, esError) {
    if (!contenedor) return;
    var previo = contenedor.querySelector('.aviso-sistema');
    if (previo) previo.remove();
    var p = el('p', {
      clase: 'aviso-sistema',
      texto: mensaje
    });
    p.style.padding = '8px 12px';
    p.style.margin = '8px 12px';
    p.style.borderRadius = '3px';
    p.style.background = esError ? 'rgba(232, 69, 139, 0.15)' : 'rgba(255, 255, 255, 0.8)';
    p.style.border = esError ? '1px solid #e8458b' : '1px solid #2f8de4';
    p.style.color = esError ? '#b01c5c' : '#1d4f99';
    contenedor.prepend(p);
    setTimeout(function () {
      if (p.parentNode) p.remove();
    }, 5000);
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
  // popularidad = posts del tablero + sus respuestas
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
  function formatoFecha(iso) {
    var d = new Date(iso);
    return dosD(d.getDate()) + '/' + dosD(d.getMonth() + 1) + '/' + d.getFullYear() +
           ' ' + dosD(d.getHours()) + ':' + dosD(d.getMinutes());
  }

  /* ---------- Rutas (según el #hash de la URL) ---------- */
  function ruta() {
    var h = location.hash.replace('#', ''), m;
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
    else render();
  }

  function limpiarFiltros() {
    estado.fecha = null;
    estado.texto = '';
    estado.pagina = 1;
    $('q').value = '';
  }

  /* ---------- Dibujar ---------- */
  function meta(texto, nombre, fecha, no) {
    return el('p', { clase: 'post-meta' },
      ['por ', el('strong', { texto: nombre }), ' · ' + formatoFecha(fecha) + ' · No.' + no]);
  }

  function render() {
    var r = ruta();
    if (r.tablero !== ambitoPrevio) { limpiarFiltros(); ambitoPrevio = r.tablero; }
    var enHilo = r.vista === 'hilo';

    renderTableros(r);
    renderCalendario(r);
    renderInfoTablero(r);

    $('hilo').hidden = !enHilo;
    $('crear').hidden = enHilo;
    $('feed').hidden = enHilo;

    if (enHilo) {
      $('filtro').hidden = true;
      $('paginacion').hidden = true;
      renderHilo(r);
    } else {
      renderFeed(r);
      renderFiltro();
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
    cuerpo.appendChild(el('p', { clase: 'post-meta' },
      ['creado por ', el('strong', { texto: t.nombre }), ' · ' + formatoFecha(t.fecha) + ' · no.' + t.no]));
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
      meta('', p.nombre, p.fecha, p.no),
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
      meta('', p.nombre, p.fecha, p.no),
      el('p', { clase: 'contenido', texto: p.contenido })
    ]));
    cont.appendChild(art);

    var resp = $('hilo-respuestas');
    resp.innerHTML = '';
    function crearRespuesta(x, esPrincipal) {
      var d = el('div', { clase: 'respuesta', id: 'r-' + x.no }, [meta('', x.nombre, x.fecha, x.no)]);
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

  // Logo -> inicio
  $('logo').addEventListener('click', function (e) {
    e.preventDefault();
    limpiarFiltros();
    ir('');
  });

  // Calendario: navegar meses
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

  // Tableros: más recientes / más populares
  Array.prototype.forEach.call(document.querySelectorAll('#orden-tableros a'), function (a) {
    a.addEventListener('click', function (e) {
      e.preventDefault();
      estado.orden = a.getAttribute('data-orden');
      renderTableros(ruta());
    });
  });

  // Búsqueda
  $('form-busqueda').addEventListener('submit', function (e) {
    e.preventDefault();
    estado.texto = $('q').value.trim().toLowerCase();
    estado.pagina = 1;
    volverAlListado();
  });

  // Quitar filtro
  $('quitar-filtro').addEventListener('click', function (e) {
    e.preventDefault();
    limpiarFiltros();
    render();
  });

  // Crear post o tablero (envío multipart/form-data al servidor)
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
      var res = await fetch(endpoint, { method: 'POST', body: formData });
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

  // Responder a un hilo (envío multipart/form-data al servidor)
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

  // Cancelar "responder a un comentario"
  $('cancelar-respuesta').addEventListener('click', function (e) {
    e.preventDefault();
    estado.respondiendoA = null;
    actualizarIndicador();
  });

  // Quitar el aviso de "nombre repetido" al corregir
  function limpiarValidez() { $('titulo').setCustomValidity(''); }
  $('titulo').addEventListener('input', limpiarValidez);
  Array.prototype.forEach.call($('form-crear').elements.tipo, function (rb) {
    rb.addEventListener('change', limpiarValidez);
  });

  // Arrancar cargando datos desde el servidor
  cargarDatosDesdeServidor();
})();
