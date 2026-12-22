#!/usr/bin/env node
// Orquestador semanal. Los agentes buscan; este programa decide qué se guarda.
//
// Variables de entorno:
//   GEMINI_API_KEY   clave de Google AI Studio. Sin ella solo lee los rankings, limpia partidos pasados y aplica manual.json.
//   GEMINI_MODELOS   modelos separados por comas (ver MODELOS_DEFECTO).
//   BUSQUEDA         tavily (por defecto): busca el código y Gemini solo extrae.
//                    google: Gemini busca con google_search; necesita facturación activa.
//   TAVILY_API_KEY   clave de Tavily.
//   MAX_LLAMADAS     presupuesto por corrida (por defecto 20).
//   DIAS_ADELANTE    días hacia adelante para buscar partidos (por defecto 45).
//   SOLO_VERIFICAR   true: solo vuelve a verificar los partidos próximos (corrida de los jueves).
//   DIAS_VERIFICAR   ventana de esa verificación (por defecto 7, o 4 con SOLO_VERIFICAR).
//   IA_SIMULADA      carpeta con respuestas guardadas; no gasta llamadas ni usa la red.
//   PR_ESTADO        OPEN, MERGED o CLOSED: cómo quedó el último PR de revisión (lo da el workflow).
//   DIR_APROBADOS    carpeta con los datos de main. Hace falta si se parte de la rama del PR.
//   DIAGNOSTICO      archivo donde guardar respuestas crudas y la comparación de partidos.
// Opción --seco: corre todo y muestra el resumen, pero no escribe nada. Opción --verificar: como SOLO_VERIFICAR.

import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sumarDias } from './comun.mjs';
import { ARCHIVO_CAMBIOS } from './issue-cambios-club.mjs';
import { ARCHIVO_AVISOS } from './issue-temporadas.mjs';
import * as partidos from './partidos.mjs';
import * as perfil from './perfil.mjs';
import * as plantel from './plantel.mjs';
import * as radar from './radar.mjs';
import * as rankings from './rankings.mjs';
import { crearReporte } from './reporte.mjs';
import * as seleccion from './seleccion.mjs';
import * as temporadas from './temporadas.mjs';
import { crearBuscadorTavily } from '../lib/busqueda.mjs';
import { crearVerificador, textoDePagina } from '../lib/fuentes.mjs';
import { crearDescargaSimulada, descargarOficial } from '../lib/rankings-oficiales.mjs';
import { conMs, fusionar } from '../lib/fusion.mjs';
import { crearClienteGemini, crearClienteSimulado } from '../lib/gemini.mjs';
import { idTorneo, mismoTorneo, nombreCanonico } from '../lib/torneos.mjs';
import { DURACION_MS, ZONA_SITIO, fechaEnZona, isoEnZona } from '../lib/tiempo.mjs';
import { convertir, convertirSeleccion, esquemaEstadoAgentes, esquemaManual, esquemaPartido, validarDatos, yaSeJugo } from '../lib/validar.mjs';

const RAIZ = fileURLToPath(new URL('../../', import.meta.url));
const MODELOS_DEFECTO = 'gemini-3.1-flash-lite'; // el único con cuota gratis; las tareas están pensadas para él

const ARCHIVOS = {
  jugadoras: 'jugadoras.json',
  clubes: 'clubes.json',
  ligas: 'ligas.json',
  partidos: 'partidos.json',
  seleccion: 'seleccion.json',
  torneos: 'torneos.json',
  rankings: 'rankings.json',
  estado: 'estado-agentes.json',
};
// Estos cambios van a Pull Request; los demás se guardan directo.
export const ARCHIVOS_PR = ['jugadoras.json', 'clubes.json', 'ligas.json', 'torneos.json'];

const MODULOS = {
  [seleccion.AGENTE]: seleccion,
  [plantel.AGENTE]: plantel,
  [perfil.AGENTE]: perfil,
  [partidos.AGENTE]: partidos,
};

const leerJSON = async (dir, archivo) => JSON.parse(await readFile(join(dir, archivo), 'utf8'));
const aJSON = (datos) => `${JSON.stringify(datos, null, 2)}\n`;

async function cargar(dir) {
  const crudos = Object.fromEntries(await Promise.all(Object.entries(ARCHIVOS).map(async ([k, a]) => [k, await leerJSON(dir, a)])));
  const manual = esquemaManual.parse(await leerJSON(dir, 'manual.json'));
  return { datos: { ...validarDatos(crudos), estado: esquemaEstadoAgentes.parse(crudos.estado) }, manual, crudos };
}

// Una alta llega como `propuesta` por Pull Request: si ya está en main, el PR se aprobó.
function aprobarPropuestas(datos) {
  for (const j of datos.jugadoras) if (j.estado === 'propuesta') j.estado = 'activa';
}

// Lo que le pasó al último PR. Abierto: se sigue acumulando. Aprobado: ya está en main.
// Cerrado sin aprobar: se recuerda con su evidencia para no volver a proponerlo.
export function atenderPr(estado, prEstado, hoy) {
  if (prEstado === 'CLOSED') {
    for (const p of estado.propuestas) {
      const rechazo = estado.rechazos.find((r) => r.clave === p.clave);
      if (rechazo) {
        if (p.fuente && !rechazo.evidencias.includes(p.fuente)) rechazo.evidencias.push(p.fuente);
        rechazo.fecha = hoy;
      } else {
        estado.rechazos.push({ clave: p.clave, texto: p.texto, evidencias: p.fuente ? [p.fuente] : [], fecha: hoy });
      }
    }
  }
  if (prEstado === 'CLOSED' || prEstado === 'MERGED') estado.propuestas = [];
}

function ejecutorDe(ctx, maximo, reporte) {
  const hechas = new Set();
  const pendientes = [];
  const estado = { llamadas: 0 };

  async function ejecutar(agente, clave = null) {
    const id = `${agente}|${clave}`;
    if (hechas.has(id)) return;
    hechas.add(id);
    if (estado.llamadas >= maximo || estado.sinCuota) {
      pendientes.push({ agente, clave });
      return;
    }
    estado.llamadas += 1;
    const respaldo = structuredClone(ctx.datos);
    const altas = [...ctx.altas];
    const directos = [...ctx.cambiosDirectos];
    const marca = reporte.marca();
    try {
      await MODULOS[agente].correr(ctx, clave);
      const { estado: _, ...resto } = ctx.datos;
      validarDatos(resto);
      esquemaEstadoAgentes.parse(ctx.datos.estado);
    } catch (error) {
      // Sin datos a medias: todo lo que hizo esta tarea se deshace.
      ctx.datos = respaldo;
      ctx.altas = altas;
      ctx.cambiosDirectos = directos;
      delete ctx.nuevos[clave ?? 'seleccion'];
      reporte.volver(marca);
      reporte.fallo(agente, `${clave ? `${clave}: ` : ''}${error.message.split('\n')[0]}`);
      // Sin cuota, las demás llamadas fallarían igual: se dejan para la siguiente corrida.
      if (error.sinCuota) {
        estado.sinCuota = true;
        pendientes.push({ agente, clave });
      }
    }
  }
  return { ejecutar, pendientes, estado };
}

// Fusiona lo nuevo con lo que había y aplica manual.json; el resultado es partidos.json.
function reconstruirPartidos(ctx, manual) {
  const { datos, ahora, reporte } = ctx;
  const vivos = datos.partidos.partidos.map(conMs).filter((p) => p && p.ms + DURACION_MS > ahora);
  const manuales = manual.partidos.flatMap((m) => {
    const club = datos.clubes[m.clubId];
    const convertido = m.tipo === 'seleccion' ? convertirSeleccion(m, m.torneoId ?? null, 'manual', ahora) : club && convertir(m, { id: m.clubId, ...club }, 'manual', ahora);
    if (!convertido) {
      // Uno que ya se jugó no es un error: solo sobra en manual.json.
      const entidad = m.tipo === 'seleccion' ? null : club && { id: m.clubId, ...club };
      const jugado = m.tipo === 'seleccion' ? convertirSeleccion({ ...m, eliminar: true }, null, 'manual', ahora) : entidad && convertir({ ...m, eliminar: true }, entidad, 'manual', ahora);
      if (yaSeJugo(jugado, ahora)) reporte.yaJugado('manual.json', `${m.local ?? ''} vs ${m.visitante ?? ''} (${m.fecha ?? m.inicio}): ya se puede quitar de manual.json`);
      else reporte.descarto('manual.json', JSON.stringify(m).slice(0, 80), 'no se pudo leer');
    }
    return convertido ? [convertido] : [];
  });

  const entidades = [
    { id: 'seleccion', zona: ZONA_SITIO, es: (p) => p.tipo === 'seleccion' },
    ...Object.entries(datos.clubes).map(([id, c]) => ({ id, zona: c.zona, es: (p) => p.clubId === id })),
  ];
  const todos = entidades.flatMap(({ id, zona, es }) => fusionar(
    { id, zona },
    vivos.filter((p) => es(p) && p.origen !== 'manual'),
    ctx.nuevos[id] ?? [],
    manuales.filter(es),
  ));
  todos.sort((a, b) => a.ms - b.ms);
  datos.partidos.partidos = todos.map(({ eliminar, ...p }) => esquemaPartido.parse(p));
}

function aplicarManualJugadoras(ctx, manual) {
  for (const [slug, campos] of Object.entries(manual.jugadoras)) {
    const j = ctx.datos.jugadoras.find((x) => x.slug === slug);
    if (j) Object.assign(j, campos);
    else ctx.reporte.descarto('manual.json', slug, 'esa jugadora no existe');
  }
}

function aplicarManualRankings(ctx, manual) {
  const { rankings: datos } = ctx.datos;
  for (const clave of ['fivb', 'norceca']) {
    const fijo = manual.rankings[clave];
    if (!fijo || JSON.stringify(fijo) === JSON.stringify(datos[clave])) continue;
    rankings.archivar(datos, clave);
    datos[clave] = { ...fijo };
  }
}

// El próximo torneo escrito a mano gana sobre el agente mientras no haya terminado.
function aplicarManualSeleccion(ctx, manual) {
  const t = manual.seleccion.proximoTorneo;
  if (!t) return;
  const fin = t.fechaFin ?? t.fechaInicio ?? ctx.hoy;
  if (fin < ctx.hoy) {
    ctx.reporte.descarto('manual.json', t.nombre, 'ya terminó: quítalo de seleccion.proximoTorneo');
    return;
  }
  ctx.datos.seleccion.proximoTorneo = {
    id: t.id ?? idTorneo(t.nombre, t.edicion),
    nombre: nombreCanonico(t.nombre, t.edicion),
    edicion: t.edicion,
    ciudad: t.ciudad ?? null,
    pais: t.pais ?? null,
    fechaInicio: t.fechaInicio ?? null,
    fechaFin: t.fechaFin ?? null,
    fuente: t.fuente,
  };
  avisarTorneoAnterior(ctx, ctx.datos.seleccion.proximoTorneo);
}

// Lo escrito a mano gana, pero si el agente halló un torneo confirmado antes, decide una persona.
function avisarTorneoAnterior(ctx, manual) {
  const hallado = ctx.proximoHallado;
  if (!hallado || mismoTorneo(hallado, manual)) return;
  if (hallado.fechaInicio && manual.fechaInicio && hallado.fechaInicio >= manual.fechaInicio) return;
  const cuando = hallado.fechaInicio ? `desde el ${hallado.fechaInicio}` : 'sin fecha';
  ctx.reporte.porRevisar(seleccion.AGENTE, `El agente halló un torneo antes del de manual.json: ${hallado.nombre} ${hallado.edicion ?? ''}, ${cuando} (${hallado.fuente}). Si es el próximo, cámbialo en seleccion.proximoTorneo.`);
}

async function escribir(dir, datos, crudos, seco) {
  const cambiados = [];
  for (const [clave, archivo] of Object.entries(ARCHIVOS)) {
    const texto = aJSON(datos[clave]);
    if (texto === aJSON(crudos[clave])) continue;
    cambiados.push(archivo);
    if (!seco) await writeFile(join(dir, archivo), texto);
  }
  return cambiados;
}

// Un cambio de club claro va directo a main: se copia a lo aprobado (sin lo que espera en el PR) y el club
// nuevo queda aprobado para buscar sus partidos en esta misma corrida. Devuelve los clubes nuevos.
function aplicarCambiosDirectos(ctx, aprobados) {
  const nuevos = [];
  for (const c of ctx.cambiosDirectos) {
    if (c.aplicado) continue;
    c.aplicado = true;
    const j = aprobados.jugadoras.find((x) => x.slug === c.slug);
    const club = ctx.datos.clubes[c.clubId];
    if (!aprobados.clubes[c.clubId]) aprobados.clubes[c.clubId] = structuredClone(club);
    if (club.ligaId && !aprobados.ligas[club.ligaId]) aprobados.ligas[club.ligaId] = structuredClone(ctx.datos.ligas[club.ligaId]);
    j.clubId = c.clubId;
    j.fuentes = { ...j.fuentes, clubId: c.fuente };
    j.revisado = ctx.hoy;
    if (!j.historialClubes.some((h) => h.club === c.historial.club && h.temporada === c.historial.temporada)) j.historialClubes.unshift(c.historial);
    ctx.aprobados.clubes.add(c.clubId);
    nuevos.push(c.clubId);
  }
  return nuevos;
}

// Lo que se guarda directo tiene que funcionar con lo que ya está aprobado en main.
function validarContraAprobados(datos, aprobados) {
  validarDatos({ ...aprobados, partidos: datos.partidos, seleccion: datos.seleccion, rankings: datos.rankings });
}

export async function correr({
  dirDatos, dirFotos, llamar, verificar, buscador = null, leerPagina = null, descargar = null, comprobarUrl = null, ahora = Date.now(), maxLlamadas = 20, diasAdelante = 45, seco = false, modo = 'real',
  prEstado = null, dirAprobados = dirDatos, soloVerificar = false, diasVerificar = soloVerificar ? 4 : 7,
}) {
  const { datos, manual, crudos } = await cargar(dirDatos);
  const archivosAprobados = Object.fromEntries(await Promise.all(['jugadoras', 'clubes', 'ligas', 'torneos'].map(async (k) => [k, await leerJSON(dirAprobados, ARCHIVOS[k])])));
  const reporte = crearReporte();
  const hoy = fechaEnZona(ahora, ZONA_SITIO);
  const aprobados = { clubes: new Set(Object.keys(archivosAprobados.clubes)), jugadoras: new Set(archivosAprobados.jugadoras.map((j) => j.slug)) };
  const diagnostico = [];
  const comparacion = [];
  const ctx = { diagnostico, comparacion, datos, manual, llamar, verificar, buscador, leerPagina, descargar, comprobarUrl, ahora, hoy, diasAdelante: soloVerificar ? diasVerificar : diasAdelante, diasVerificar, soloVerificar, reporte, aprobados, altas: [], cambiosDirectos: [], nuevos: {}, torneosDetectados: [], avisosTemporada: [] };
  if (!soloVerificar) {
    atenderPr(ctx.datos.estado, prEstado, hoy);
    // Con el PR abierto, una `propuesta` todavía no está aprobada.
    if (prEstado !== 'OPEN') aprobarPropuestas(ctx.datos);
  }

  const contador = ctx.datos.estado.tavily;
  if (buscador && contador?.mes === hoy.slice(0, 7)) buscador.usarPrevios(contador.creditos);
  const previos = ctx.datos.estado.pendientes;
  const { ejecutar, pendientes, estado } = ejecutorDe(ctx, maxLlamadas, reporte);

  // No usa IA: no gasta presupuesto y corre aunque no haya clave de Gemini.
  if (descargar && !soloVerificar) await rankings.correr(ctx);
  if (comprobarUrl && !soloVerificar) await temporadas.revisar(ctx);

  if (llamar) {
    // Lo que está por jugarse va antes que todo: que no lo deje fuera el presupuesto.
    const hastaVerificar = sumarDias(hoy, diasVerificar);
    if (seleccion.juegaPronto(ctx.datos, ahora, hastaVerificar)) await ejecutar(seleccion.AGENTE);
    for (const club of partidos.clubesPorVerificar(ctx.datos, aprobados.clubes, ahora, hastaVerificar)) await ejecutar(partidos.AGENTE, club);
  }
  // Radar de fichajes: quien sale en una nota de fichaje reciente se revisa en esta corrida. El jueves no
  // se toca el PR: solo puede aplicar un cambio de club claro, y su perfil completo va primero el lunes.
  const porRadar = llamar ? await radar.revisar(ctx) : [];
  for (const slug of porRadar) await ejecutar(perfil.AGENTE, slug);
  // Los partidos del club nuevo se buscan en esta misma corrida, con el rango completo aunque sea jueves:
  // no tiene nada guardado.
  const buscarPartidosDe = async (clubes) => {
    const rango = ctx.diasAdelante;
    ctx.diasAdelante = diasAdelante;
    for (const club of clubes) await ejecutar(partidos.AGENTE, club);
    ctx.diasAdelante = rango;
  };
  await buscarPartidosDe(aplicarCambiosDirectos(ctx, archivosAprobados));
  if (llamar && soloVerificar) {
    for (const club of partidos.clubesSinPartidos(ctx.datos, aprobados.clubes, ahora)) await ejecutar(partidos.AGENTE, club);
  }
  if (llamar && !soloVerificar) {
    // Lo que no cupo la semana pasada va primero.
    for (const { agente, clave } of previos) if (MODULOS[agente]) await ejecutar(agente, clave);
    await ejecutar(seleccion.AGENTE);
    for (const clave of seleccion.torneosPorRevisar(ctx)) await ejecutar(seleccion.AGENTE, clave);
    await ejecutar(plantel.AGENTE);
    for (const clave of plantel.listasPorRevisar(ctx.datos, hoy)) await ejecutar(plantel.AGENTE, clave);
    for (const slug of perfil.porRevisar(ctx.datos.jugadoras, ctx.altas, ctx.datos.estado.revisado)) await ejecutar(perfil.AGENTE, slug);
    aplicarCambiosDirectos(ctx, archivosAprobados); // sus partidos van en la vuelta de abajo
    for (const club of partidos.clubesPorRevisar(ctx.datos, aprobados.clubes)) await ejecutar(partidos.AGENTE, club);
  }

  reconstruirPartidos(ctx, manual);
  aplicarManualJugadoras(ctx, manual);
  aplicarManualSeleccion(ctx, manual);
  aplicarManualRankings(ctx, manual);

  const { estado: _, ...resto } = ctx.datos;
  validarDatos(resto);
  validarContraAprobados(ctx.datos, archivosAprobados);

  const busqueda = buscador ? await buscador.resumen() : null;
  if (busqueda) ctx.datos.estado.tavily = { mes: hoy.slice(0, 7), creditos: busqueda.mes };

  const marcaDeTiempo = isoEnZona(ahora, ZONA_SITIO);
  ctx.datos.partidos.actualizado = marcaDeTiempo;
  ctx.datos.estado.ultimaCorrida = marcaDeTiempo;
  // Los pendientes son del lunes: la verificación del jueves no los corre ni los pierde.
  const delRadar = porRadar.map((slug) => ({ agente: perfil.AGENTE, clave: slug })).filter((p) => !previos.some((x) => x.agente === p.agente && x.clave === p.clave));
  ctx.datos.estado.pendientes = soloVerificar ? [...previos, ...delRadar] : pendientes;

  const cambiados = await escribir(dirDatos, ctx.datos, crudos, seco);
  // Con DIR_APROBADOS aparte (la rama del PR), main recibe el cambio de club por su cuenta: el workflow copia de ahí.
  if (!seco && ctx.cambiosDirectos.length && dirAprobados !== dirDatos) {
    for (const k of ['jugadoras', 'clubes', 'ligas']) await writeFile(join(dirAprobados, ARCHIVOS[k]), aJSON(archivosAprobados[k]));
  }
  if (!seco) {
    for (const slug of ctx.altas) {
      const carpeta = join(dirFotos, 'jugadoras', slug);
      await mkdir(carpeta, { recursive: true });
      await writeFile(join(carpeta, '.gitkeep'), '');
    }
  }
  return {
    cambiados,
    pendientes,
    busqueda,
    diagnostico,
    comparacion,
    llamadas: estado.llamadas,
    altas: ctx.altas,
    reporte,
    resumen: reporte.resumen({ modo, llamadas: estado.llamadas, maximo: maxLlamadas, pendientes, busqueda }),
    cuerpoPr: reporte.cuerpoPr(ctx.datos.estado.propuestas),
    avisosTemporada: ctx.avisosTemporada,
    cambiosDirectos: ctx.cambiosDirectos.map(({ slug, nombre, antes, despues, fuente, fecha }) => ({ slug, nombre, antes, despues, fuente, fecha })),
    hayPr: ctx.datos.estado.propuestas.length > 0 || cambiados.some((a) => ARCHIVOS_PR.includes(a)),
  };
}

// --seco no escribe en data/, pero los créditos sí se gastan: se anotan aparte, fuera del repo.
const CONTADOR_LOCAL = join(RAIZ, '.tavily-creditos.json');

async function creditosLocales(hoy) {
  try {
    const { mes, creditos } = JSON.parse(await readFile(CONTADOR_LOCAL, 'utf8'));
    return mes === hoy.slice(0, 7) ? creditos : 0;
  } catch {
    return 0;
  }
}

async function main() {
  const seco = process.argv.includes('--seco');
  const soloVerificar = process.argv.includes('--verificar') || process.env.SOLO_VERIFICAR === 'true';
  const simulada = process.env.IA_SIMULADA;
  const clave = process.env.GEMINI_API_KEY;
  const ahora = Date.now();
  const hoy = fechaEnZona(ahora, ZONA_SITIO);
  const dirAgentes = join(RAIZ, 'agentes');

  let llamar = null;
  let buscador = null;
  let modo = 'sin IA';
  if (simulada) {
    llamar = crearClienteSimulado(join(process.cwd(), simulada), hoy);
    modo = 'simulado';
  } else if (clave) {
    const modelos = (process.env.GEMINI_MODELOS || MODELOS_DEFECTO).split(',').map((m) => m.trim()).filter(Boolean);
    const proveedor = process.env.BUSQUEDA || 'tavily';
    if (!['tavily', 'google'].includes(proveedor)) throw new Error(`BUSQUEDA debe ser tavily o google, no ${proveedor}`);
    llamar = crearClienteGemini({ clave, modelos, hoy, dirAgentes });
    if (proveedor === 'tavily') buscador = crearBuscadorTavily({ clave: process.env.TAVILY_API_KEY, creditosPrevios: await creditosLocales(hoy) });
    modo = `Gemini (${modelos.join(', ')}) · búsqueda: ${proveedor}`;
  } else {
    console.log('Sin GEMINI_API_KEY: solo leo los rankings, limpio partidos pasados y aplico data/manual.json.');
  }

  const r = await correr({
    dirDatos: join(RAIZ, 'data'),
    dirFotos: join(RAIZ, 'src/assets/fotos'),
    llamar,
    verificar: crearVerificador({ red: !simulada }),
    buscador,
    // Con Tavily las páginas se leen con extract.
    leerPagina: simulada || buscador ? null : textoDePagina,
    descargar: simulada ? crearDescargaSimulada((nombre) => readFile(join(RAIZ, 'scripts/pruebas/paginas', nombre), 'utf8')) : descargarOficial,
    comprobarUrl: simulada ? async () => ({ responde: true, detalle: 'simulado' }) : temporadas.comprobarUrl,
    ahora,
    maxLlamadas: Number(process.env.MAX_LLAMADAS || 20),
    diasAdelante: Number(process.env.DIAS_ADELANTE || 45),
    soloVerificar,
    ...(process.env.DIAS_VERIFICAR ? { diasVerificar: Number(process.env.DIAS_VERIFICAR) } : {}),
    seco,
    modo: soloVerificar ? `${modo} · solo verificación de partidos` : modo,
    prEstado: process.env.PR_ESTADO || null,
    dirAprobados: process.env.DIR_APROBADOS || undefined,
  });

  if (r.busqueda) await writeFile(CONTADOR_LOCAL, JSON.stringify({ mes: hoy.slice(0, 7), creditos: r.busqueda.mes }));
  console.log(r.resumen);
  if (process.env.DIAGNOSTICO) await writeFile(process.env.DIAGNOSTICO, JSON.stringify({ tareas: r.diagnostico, comparacion: r.comparacion }, null, 2));
  console.log(`Archivos con cambios${seco ? ' (no se escribieron)' : ''}: ${r.cambiados.join(', ') || 'ninguno'}`);
  if (!seco) await writeFile(join(RAIZ, 'revision-semanal.md'), r.cuerpoPr);
  // Lo lee issue-temporadas.mjs. Sin avisos no queda archivo: uno viejo abriría un issue de más.
  const archivoAvisos = join(RAIZ, ARCHIVO_AVISOS);
  await rm(archivoAvisos, { force: true });
  if (!seco && r.avisosTemporada.length) {
    await writeFile(archivoAvisos, r.avisosTemporada.map(({ texto, fuente }) => `- ${texto}${fuente ? ` ([calendario](${fuente}))` : ''}`).join('\n'));
  }
  // Lo lee issue-cambios-club.mjs (y el workflow, para el mensaje del commit). Sin cambios no queda archivo.
  const archivoCambios = join(RAIZ, ARCHIVO_CAMBIOS);
  await rm(archivoCambios, { force: true });
  if (!seco && r.cambiosDirectos.length) await writeFile(archivoCambios, JSON.stringify(r.cambiosDirectos, null, 2));
  if (r.hayPr) console.log(`\n${r.cuerpoPr}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, r.resumen);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
