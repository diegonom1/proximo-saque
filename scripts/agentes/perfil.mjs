// Agente 02: ficha de una jugadora.

import { z } from 'zod';
import { SITIOS_LIGA, planPerfil } from './busquedas.mjs';
import { confianza, consultar, proponer, sumarDias, textoN, validos } from './comun.mjs';
import { OFICIALES, esOficial } from './plantel.mjs';
import { normalizarUrl } from '../lib/busqueda.mjs';
import { compararFechas, dominio, esDominio, esListado, fechaDeUrl } from '../lib/fuentes.mjs';
import { normal } from '../lib/fusion.mjs';
import { mencionaA, slugDe } from '../lib/nombres.mjs';
import { zonaValida } from '../lib/tiempo.mjs';

export const AGENTE = '02-perfil';

const POSICIONES = ['Acomodadora', 'Opuesta', 'Atacante', 'Central', 'Líbero'];
const REDES = ['instagram', 'tiktok', 'x', 'facebook', 'youtube'];
const campo = z.object({ valor: z.unknown(), fuente: textoN, confianza, motivo: textoN }).nullable().optional();
const esquema = z.object({
  slug: z.string(),
  nombreCompleto: campo,
  fechaNacimiento: campo,
  origen: campo,
  estaturaCm: campo,
  posicion: campo,
  club: campo,
  historialClubes: z.array(z.unknown()).nullable().optional(),
  redes: z.array(z.unknown()).nullable().optional(),
  destacados: z.array(z.unknown()).nullable().optional(),
  dudas: z.array(z.unknown()).nullable().optional(),
});
const esquemaOrigen = z.object({ ciudad: textoN, estado: textoN, pais: textoN });
const esquemaClub = z.object({ nombre: z.string().min(1), liga: textoN, pais: textoN, ciudad: textoN, zonaHoraria: textoN, sitio: textoN, volleybox: textoN });
const esquemaHistorial = z.object({ club: z.string().min(1), pais: textoN, temporada: textoN, fuente: z.string() });
const esquemaRed = z.object({ red: z.enum(REDES), url: z.url(), fuente: z.string() });
const esquemaDestacado = z.object({ texto: z.string().min(1), anio: z.number().int().nullable().optional(), fuente: z.string() });

const VALIDADORES = {
  nombreCompleto: (v) => (typeof v === 'string' && v.trim().length > 3 ? v.trim() : null),
  fechaNacimiento(v, ctx) {
    if (!z.iso.date().safeParse(v).success) return null;
    const edad = Number(ctx.hoy.slice(0, 4)) - Number(v.slice(0, 4));
    return edad >= 15 && edad <= 50 ? v : null; // fuera de eso casi seguro es otra persona
  },
  // Lo que el agente deja vacío no borra lo que ya estaba.
  origen(v, _, j) {
    const r = esquemaOrigen.safeParse(v);
    if (!r.success || !(r.data.ciudad || r.data.estado || r.data.pais)) return null;
    return { ciudad: r.data.ciudad ?? j.origen?.ciudad ?? null, estado: r.data.estado ?? j.origen?.estado ?? null, pais: r.data.pais ?? j.origen?.pais ?? null };
  },
  estaturaCm: (v) => (Number.isInteger(v) && v >= 150 && v <= 215 ? v : null),
  posicion: (v) => (POSICIONES.includes(v) ? v : null),
};

// "Sofia Maldonado Diaz" y "Sofía Maldonado Díaz" son lo mismo: los acentos no se pisan.
const mismoValor = (a, b) => (typeof a === 'string' && typeof b === 'string' ? normal(a) === normal(b) : JSON.stringify(a) === JSON.stringify(b));

function buscarClub(clubes, nombre) {
  const n = normal(nombre);
  return Object.entries(clubes).find(([, c]) => [c.nombre, ...c.alias].some((a) => normal(a) === n))?.[0] ?? null;
}

function buscarLiga(ligas, nombre) {
  const n = normal(nombre ?? '');
  return Object.entries(ligas).find(([, l]) => normal(l.nombre) === n)?.[0] ?? null;
}

function crearClub(ctx, valor) {
  const { clubes, ligas } = ctx.datos;
  let ligaId = buscarLiga(ligas, valor.liga);
  if (!ligaId && valor.liga) {
    ligaId = slugDe(`${valor.liga} ${valor.pais ?? ''}`);
    ligas[ligaId] = { nombre: valor.liga, pais: valor.pais ?? null, temporada: null, calendarioOficialUrl: null, plataformas: [], revisado: null };
  }
  const id = slugDe(valor.nombre);
  clubes[id] = {
    nombre: valor.nombre,
    alias: [],
    ligaId,
    pais: valor.pais ?? null,
    ciudad: valor.ciudad ?? null,
    zona: valor.zonaHoraria,
    volleybox: { url: valor.volleybox ?? null, widgetId: null },
    sitio: valor.sitio ?? null,
    calendarioUrl: null,
  };
  return id;
}

// Federaciones y ligas de cada país: un anuncio suyo vale como comunicado. La prensa y Volleybox, no.
const OFICIALES_PAIS = {
  Italia: ['federvolley.it', 'legavolleyfemminile.it'], Brasil: ['cbv.com.br'], Francia: ['ffvolley.org', 'lnv.fr'], España: ['rfevb.com'],
  Perú: ['fpv.org.pe'], México: ['fmvb.org'], 'Estados Unidos': ['usavolleyball.org', 'lovb.com'], China: ['volleychina.org'],
  Eslovenia: ['odbojka.si'], Polonia: ['pzps.pl'], Turquía: ['tvf.org.tr'], Rumania: ['frvolei.ro'], Portugal: ['fpvoleibol.pt'],
};
export const DIAS_CAMBIO_DIRECTO = 30;

// Quién puede anunciar el cambio: el club de antes o el nuevo (con el sitio que tenemos en clubes.json,
// no el que diga Gemini), la liga de cualquiera de los dos o la federación.
function dominiosDelCambio(ctx, j, id, valor) {
  const { clubes, ligas } = ctx.datos;
  const clubesDelCambio = [clubes[j.clubId], clubes[id]].filter(Boolean);
  const ligasDelCambio = [...clubesDelCambio.map((c) => c.ligaId), buscarLiga(ligas, valor.liga)].filter(Boolean);
  return [
    ...OFICIALES,
    ...clubesDelCambio.map((c) => c.sitio),
    ...ligasDelCambio.map((l) => ligas[l]?.calendarioOficialUrl),
  ].map((u) => (u?.includes('/') ? dominio(u) : u)).filter(Boolean)
    .concat(ligasDelCambio.flatMap((l) => SITIOS_LIGA[l] ?? []))
    .concat([valor.pais, ...clubesDelCambio.map((c) => c.pais)].flatMap((p) => OFICIALES_PAIS[p] ?? []));
}

// Un cambio claro se aplica directo en main, sin esperar el PR: lo anuncia el club, la liga o la
// federación, la nota es de los últimos 30 días y su texto nombra a la jugadora y al club nuevo.
// Si no, sigue yendo al PR. Devuelve el motivo por el que no es directo, o null si lo es.
function motivoNoDirecto(ctx, j, { id, valor, fuente, fecha, texto }) {
  if (!ctx.aprobados?.jugadoras.has(j.slug)) return 'todavía no está aprobada en main';
  if (ctx.manual?.jugadoras?.[j.slug]?.clubId !== undefined) return 'manual.json fija su club';
  if (!esDominio(fuente, dominiosDelCambio(ctx, j, id, valor))) return 'la fuente no es del club, la liga ni la federación';
  if (!fecha || fecha.length !== 10) return 'no se sabe la fecha de la nota';
  if (fecha < sumarDias(ctx.hoy, -DIAS_CAMBIO_DIRECTO)) return `la nota es de hace más de ${DIAS_CAMBIO_DIRECTO} días`;
  if (!texto) return 'no hay texto de la fuente para comprobarlo';
  const pagina = { url: fuente, titulo: '', contenido: texto };
  const nombres = [valor.nombre, ...(id ? ctx.datos.clubes[id].alias : [])].map(normal);
  if (!mencionaA(pagina, j.nombre) || !nombres.some((n) => normal(texto).includes(n))) return 'el texto no nombra a la jugadora y al club nuevo';
  const rechazo = ctx.datos.estado.rechazos.find((r) => r.clave === `club:${j.slug}:${normal(valor.nombre)}`);
  if (rechazo && rechazo.evidencias.includes(fuente)) return 'se rechazó en un PR con esta misma fuente';
  return null;
}

function aplicarDirecto(ctx, j, { id, valor, fuente, fecha, antes }) {
  const clubId = id ?? crearClub(ctx, valor);
  j.clubId = clubId;
  j.fuentes.clubId = fuente;
  j.revisado = ctx.hoy;
  const temporada = temporadaActual(ctx.hoy);
  const entrada = { club: ctx.datos.clubes[clubId].nombre, pais: valor.pais ?? ctx.datos.clubes[clubId].pais, temporada, fuente };
  if (!j.historialClubes.some((h) => normal(h.club) === normal(entrada.club) && h.temporada === temporada)) j.historialClubes.unshift(entrada);
  ctx.cambiosDirectos.push({ slug: j.slug, nombre: j.nombre, antes, despues: entrada.club, clubId, fuente, fecha, historial: entrada });
  ctx.reporte.encontro(AGENTE, `Cambio de club aplicado directo en main: ${j.nombre}: ${antes} → ${entrada.club} (${fecha}, ${fuente})`);
}

async function cambiarClub(ctx, j, c, verificar, fechaDe = fechaDeUrl, textoDe = () => null) {
  if (!c?.valor) return false;
  const r = esquemaClub.safeParse(c.valor);
  const fuente = await verificar(c.fuente);
  if (!r.success || !fuente) {
    ctx.reporte.descarto(AGENTE, `club de ${j.nombre}`, !r.success ? 'formato inválido' : 'sin fuente verificable');
    return false;
  }
  const valor = r.data;
  const id = buscarClub(ctx.datos.clubes, valor.nombre);
  if (id && id === j.clubId) return false;
  // Si las fuentes se contradicen, gana la más reciente: una separación de noviembre le gana a una renovación de febrero.
  const nueva = fechaDe(fuente);
  const vigente = fechaDelClub(ctx, j, fechaDe);
  if (compararFechas(nueva, vigente) < 0) {
    ctx.reporte.descarto(AGENTE, `club de ${j.nombre}: ${valor.nombre} (${nueva})`, `la fuente de ${ctx.datos.clubes[j.clubId]?.nombre ?? 'su club'} es más reciente (${vigente})`);
    return false;
  }
  if (c.confianza === 'baja') {
    ctx.reporte.duda(`Posible cambio de club de ${j.nombre}: ${valor.nombre}`, fuente);
    return false;
  }
  if (!id && !zonaValida(valor.zonaHoraria)) {
    ctx.reporte.duda(`${j.nombre} estaría en ${valor.nombre}, pero falta su zona horaria`, fuente);
    return false;
  }
  const antes = j.clubId ? ctx.datos.clubes[j.clubId]?.nombre : 'sin club';
  const cambio = { id, valor, fuente, fecha: nueva, texto: textoDe(fuente), antes };
  const motivo = motivoNoDirecto(ctx, j, cambio);
  if (!motivo) {
    aplicarDirecto(ctx, j, cambio);
    return true;
  }
  // El jueves no se toca el PR: lo que no es directo se revisa completo el lunes.
  if (ctx.soloVerificar) {
    ctx.reporte.porRevisar(AGENTE, `${j.nombre}: ${antes} → ${valor.nombre} no se aplicó directo (${motivo}); se revisa el lunes (${fuente})`);
    return false;
  }
  if (!motivo.startsWith('todavía')) ctx.reporte.encontro(AGENTE, `${j.nombre}: ${antes} → ${valor.nombre} va al PR (${motivo})`);
  if (!proponer(ctx, AGENTE, { clave: `club:${j.slug}:${normal(valor.nombre)}`, seccion: 'Cambios de club', texto: `${j.nombre}: ${antes} → ${valor.nombre}`, fuente })) return false;
  j.clubId = id ?? crearClub(ctx, valor);
  j.fuentes.clubId = fuente;
  return true;
}

// De julio en adelante ya corre la temporada siguiente: en noviembre de 2026 es la 2026-27.
export function temporadaActual(hoy) {
  const [anio, mes] = hoy.split('-').map(Number);
  const inicio = mes >= 7 ? anio : anio - 1;
  return `${inicio}-${String(inicio + 1).slice(2)}`;
}

const esTemporada = (temporada, actual) => {
  const m = /^(\d{4})[-/](\d{2,4})$/.exec(temporada ?? '');
  return Boolean(m) && `${m[1]}-${m[2].slice(-2)}` === actual;
};

// Países con una sola zona, o donde casi todos los clubes están en la misma. Los demás van a dudas.
const ZONA_DE_PAIS = {
  Alemania: 'Europe/Berlin', China: 'Asia/Shanghai', Eslovenia: 'Europe/Ljubljana', España: 'Europe/Madrid', Francia: 'Europe/Paris', Grecia: 'Europe/Athens',
  Italia: 'Europe/Rome', México: 'America/Mexico_City', Perú: 'America/Lima', Polonia: 'Europe/Warsaw', Rumania: 'Europe/Bucharest', Turquía: 'Europe/Istanbul',
};

const nombresDe = (club) => new Set([club?.nombre, ...(club?.alias ?? [])].filter(Boolean).map(normal));

// La fuente más reciente que respalda su club actual: la del club o la de su historial de esta temporada.
function fechaDelClub(ctx, j, fechaDe) {
  if (!j.clubId) return null;
  const nombres = nombresDe(ctx.datos.clubes[j.clubId]);
  const actual = temporadaActual(ctx.hoy);
  const fechas = [j.fuentes.clubId, ...j.historialClubes.filter((h) => nombres.has(normal(h.club)) && esTemporada(h.temporada, actual)).map((h) => h.fuente)]
    .map((u) => (u ? fechaDe(u) : null)).filter(Boolean);
  return fechas.reduce((max, f) => (compararFechas(f, max) > 0 || !max ? f : max), null);
}

// Con club, el historial de esta temporada puede contradecirlo: un club distinto con una fuente más
// reciente que la del club actual es un cambio de club, aunque Gemini repita el que ya teníamos.
function clubMasReciente(ctx, j, fechaDe) {
  const vigente = fechaDelClub(ctx, j, fechaDe);
  if (!vigente) return null;
  const nombres = nombresDe(ctx.datos.clubes[j.clubId]);
  const actual = temporadaActual(ctx.hoy);
  return j.historialClubes
    .filter((h) => h.fuente && esTemporada(h.temporada, actual) && !nombres.has(normal(h.club)) && buscarClub(ctx.datos.clubes, h.club) !== j.clubId)
    .map((h) => ({ h, fecha: fechaDe(h.fuente) }))
    .filter((x) => compararFechas(x.fecha, vigente) > 0)
    .sort((a, b) => compararFechas(b.fecha, a.fecha))[0]?.h ?? null;
}

// Sin club, el historial de esta temporada dice dónde juega. Lo guardado ya pasó su verificación.
function clubDelHistorial(ctx, j) {
  const actual = temporadaActual(ctx.hoy);
  const h = j.historialClubes.find((x) => x.fuente && esTemporada(x.temporada, actual));
  if (!h) return false;
  return cambiarClub(ctx, j, { valor: { nombre: h.club, pais: h.pais, zonaHoraria: ZONA_DE_PAIS[h.pais] ?? null }, fuente: h.fuente }, async (url) => url);
}

// Agrega a una lista lo que trae el agente; lo que ya estaba se conserva.
async function agregar(ctx, j, { actual, nuevos, tipo, claveDe, etiqueta, formar, verificar }) {
  const lista = [...actual];
  let agregados = 0;
  for (const x of nuevos) {
    const clave = claveDe(x);
    if (actual.some((a) => claveDe(a) === clave)) continue;
    const fuente = await verificar(x.fuente);
    if (!fuente) ctx.reporte.descarto(AGENTE, `${tipo} de ${j.nombre}`, `la fuente no pasó (${x.fuente})`);
    if (fuente && proponer(ctx, AGENTE, { clave: `perfil:${j.slug}:${tipo}:${clave}`, seccion: 'Perfiles', texto: `${j.nombre}: ${etiqueta(x)}`, fuente })) {
      lista.push(formar({ ...x, fuente }));
      agregados += 1;
    }
  }
  return { lista, agregados };
}

const MAX_DESTACADOS = 6;

// Uno sin año no se puede comparar, así que nunca es el que sale.
const masAntiguo = (lista) => lista.reduce((viejo, d) => (d.anio !== null && (!viejo || d.anio < viejo.anio) ? d : viejo), null);

// Con la lista llena, uno nuevo solo entra si es más reciente que el más antiguo, y toma su lugar.
// Si no lo es, no se propone nada: de lo contrario saldría un PR sin cambios.
async function agregarDestacados(ctx, j, nuevos, verificar) {
  const lista = [...j.destacados];
  let agregados = 0;
  for (const d of [...nuevos].sort((a, b) => (b.anio ?? 0) - (a.anio ?? 0))) {
    const clave = normal(d.texto);
    if (lista.some((x) => normal(x.texto) === clave)) continue;
    const llena = lista.length >= MAX_DESTACADOS;
    const sale = llena ? masAntiguo(lista) : null;
    if (llena && !(sale && d.anio > sale.anio)) {
      ctx.reporte.descarto(AGENTE, `destacado de ${j.nombre}`, `la lista está llena y "${d.texto}" no es más reciente que el más antiguo`);
      continue;
    }
    const fuente = await verificar(d.fuente);
    if (!fuente) {
      ctx.reporte.descarto(AGENTE, `destacado de ${j.nombre}`, `la fuente no pasó (${d.fuente})`);
      continue;
    }
    const texto = sale ? `${j.nombre}: sale "${sale.texto}" (${sale.anio}) y entra "${d.texto}" (${d.anio})` : `${j.nombre}: ${d.texto}`;
    if (!proponer(ctx, AGENTE, { clave: `perfil:${j.slug}:destacado:${clave}`, seccion: 'Perfiles', texto, fuente })) continue;
    const nuevo = { texto: d.texto, anio: d.anio ?? null, fuente };
    if (sale) lista[lista.indexOf(sale)] = nuevo;
    else lista.push(nuevo);
    agregados += 1;
  }
  return { lista, agregados };
}

export async function correr(ctx, slug) {
  const j = ctx.datos.jugadoras.find((x) => x.slug === slug);
  if (!j) throw new Error(`no existe ${slug}`);
  const club = j.clubId ? ctx.datos.clubes[j.clubId] : null;
  const campos = ['nombreCompleto', 'fechaNacimiento', 'origen', 'estaturaCm'];
  const entrada = {
    jugadora: { slug, nombre: j.nombre, posicion: j.posicion, club: club ? `${club.nombre} (${club.pais})` : null },
    conocido: {
      ...(club && j.fuentes.clubId ? { club: { valor: club.nombre, fuente: j.fuentes.clubId } } : {}),
      ...Object.fromEntries(campos.filter((c) => j[c] !== null).map((c) => [c, { valor: j[c], fuente: j.fuentes[c] ?? null }])),
    },
    faltan: [...campos.filter((c) => j[c] === null), ...(club ? [] : ['club']), 'historialClubes', 'redes', 'destacados'],
  };
  const { respuesta, verificar: verificarFuente, resultados = [] } = await consultar(ctx, AGENTE, slug, entrada, esquema, planPerfil(ctx, j, club));
  // La fecha de publicación que dio el buscador; si no, la de la URL.
  const fechas = new Map(resultados.filter((r) => r.fecha).map((r) => [normalizarUrl(r.url), r.fecha]));
  const fechaDe = (url) => fechas.get(normalizarUrl(url)) ?? fechaDeUrl(url);
  const textos = new Map(resultados.map((r) => [normalizarUrl(r.url), `${r.titulo ?? ''}\n${r.contenido ?? ''}`]));
  const textoDe = (url) => textos.get(normalizarUrl(url)) ?? null;
  // Una búsqueda, un filtro o una lista de jugadoras no es su ficha, aunque la nombre.
  const verificar = async (url) => (esListado(url) ? null : verificarFuente(url));
  if (respuesta.slug !== slug) throw new Error(`la respuesta es de ${respuesta.slug}, no de ${slug}`);
  // El jueves solo cuenta un cambio de club claro, que va directo a main; lo demás espera al lunes.
  // No cambia `revisado`: el lunes su perfil se revisa completo.
  if (ctx.soloVerificar) {
    await cambiarClub(ctx, j, respuesta.club, verificar, fechaDe, textoDe);
    return;
  }

  let datosNuevos = 0;
  for (const [nombre, validar] of Object.entries(VALIDADORES)) {
    const c = respuesta[nombre];
    if (c?.valor == null) continue;
    const valor = validar(c.valor, ctx, j);
    // Lo que ya tenemos no necesita fuente nueva: la del boletín no llega en los resultados de Tavily.
    if (mismoValor(valor, j[nombre])) continue;
    const fuente = await verificar(c.fuente);
    if (valor === null || !fuente) {
      ctx.reporte.descarto(AGENTE, `${nombre} de ${j.nombre}`, valor === null ? 'valor inválido' : `la fuente no pasó (${c.fuente ?? 'sin fuente'})`);
      continue;
    }
    // La posición es la de su última lista con la Selección: la plantilla de un club no la cambia.
    if (nombre === 'posicion' && !esOficial(fuente)) {
      ctx.reporte.descarto(AGENTE, `posición de ${j.nombre}`, `no es una lista oficial de la Selección (${fuente})`);
      continue;
    }
    const texto = `${j.nombre}: ${nombre} ${typeof valor === 'object' ? JSON.stringify(valor) : valor}`;
    if (!proponer(ctx, AGENTE, { clave: `perfil:${slug}:${nombre}:${JSON.stringify(valor)}`, seccion: 'Perfiles', texto, fuente })) continue;
    j[nombre] = valor;
    j.fuentes[nombre] = fuente;
    datosNuevos += 1;
  }
  const cambioClub = await cambiarClub(ctx, j, respuesta.club, verificar, fechaDe, textoDe);
  if (cambioClub) datosNuevos += 1;

  const descartar = (etiqueta) => (x, motivo) => ctx.reporte.descarto(AGENTE, `${etiqueta} de ${j.nombre}`, `formato inválido (${motivo})`);
  const historial = await agregar(ctx, j, {
    actual: j.historialClubes,
    nuevos: validos(respuesta.historialClubes, esquemaHistorial, descartar('club')),
    tipo: 'club',
    claveDe: (h) => `${normal(h.club)}|${h.temporada ?? ''}`,
    etiqueta: (h) => `club ${h.club} (${h.temporada ?? 'temporada por confirmar'})`,
    formar: (h) => ({ club: h.club, pais: h.pais ?? null, temporada: h.temporada ?? null, fuente: h.fuente }),
    verificar,
  });
  // Una entrada sin temporada es la misma que la que trae temporada, si una de las dos es nueva:
  // lo que ya estaba guardado no se quita porque el agente no haya encontrado nada.
  const guardadas = new Set(j.historialClubes);
  j.historialClubes = historial.lista.filter((h, _, todos) => h.temporada || !todos.some((o) => o.temporada && normal(o.club) === normal(h.club) && !(guardadas.has(h) && guardadas.has(o))));
  if (!j.clubId && await clubDelHistorial(ctx, j)) datosNuevos += 1;
  else if (j.clubId && !cambioClub) {
    const h = clubMasReciente(ctx, j, fechaDe);
    const valor = h && { nombre: h.club, pais: h.pais, zonaHoraria: ZONA_DE_PAIS[h.pais] ?? null };
    if (h && await cambiarClub(ctx, j, { valor, fuente: h.fuente, confianza: 'media' }, async (url) => url, fechaDe, textoDe)) datosNuevos += 1;
  }
  const redes = await agregar(ctx, j, {
    actual: j.redes,
    nuevos: validos(respuesta.redes, esquemaRed, descartar('red')),
    tipo: 'red',
    claveDe: (r) => r.url,
    etiqueta: (r) => `${r.red} ${r.url}`,
    formar: (r) => r,
    verificar,
  });
  j.redes = redes.lista;
  const destacados = await agregarDestacados(ctx, j, validos(respuesta.destacados, esquemaDestacado, descartar('destacado')), verificar);
  j.destacados = destacados.lista;
  datosNuevos += historial.agregados + redes.agregados + destacados.agregados;

  for (const d of respuesta.dudas ?? []) ctx.reporte.duda(`${j.nombre}: ${typeof d === 'string' ? d : JSON.stringify(d)}`);
  // `revisado` solo cambia si hubo novedades: si no, cada corrida abriría un PR sin nada que revisar.
  if (datosNuevos > 0) j.revisado = ctx.hoy;
  ctx.datos.estado.revisado[`perfil:${slug}`] = ctx.hoy;
  ctx.reporte.encontro(AGENTE, `${j.nombre}: ${datosNuevos} dato(s) verificado(s)`);
}

// Altas nuevas primero; luego las 4 con revisión más vieja. La fecha sale de estado-agentes.json,
// que se guarda directo: si un PR tarda en aprobarse, la rotación sigue avanzando.
export function porRevisar(jugadoras, altas, revisado) {
  const fecha = (j) => revisado[`perfil:${j.slug}`] ?? j.revisado ?? '';
  const viejas = jugadoras
    .filter((j) => j.estado === 'activa' && !altas.includes(j.slug))
    .sort((a, b) => fecha(a).localeCompare(fecha(b)))
    .slice(0, 4)
    .map((j) => j.slug);
  return [...altas, ...viejas];
}
