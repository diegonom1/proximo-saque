// Radar de fichajes: noticias de los últimos días de cada seleccionada con palabras de fichaje en el
// idioma de su liga. No usa IA: solo decide a quién revisarle el perfil en esta misma corrida,
// aunque no le toque en la rotación. Cuesta 1 crédito de Tavily por jugadora activa.

import { sumarDias } from './comun.mjs';
import { normal } from '../lib/fusion.mjs';
import { mencionaA } from '../lib/nombres.mjs';

export const AGENTE = 'radar-fichajes';
export const DIAS_RADAR = 10;

// Las primeras van en la búsqueda; todas sirven para reconocer la nota.
export const PALABRAS = {
  es: ['fichaje', 'firma', 'refuerzo', 'se despide', 'nuevo club', 'contratación', 'se incorpora', 'se integra'],
  it: ['ufficiale', 'lascia', 'separazione', 'arriva', 'ingaggio', 'firma', 'nuova schiacciatrice', 'mercato', 'saluta', 'rinforzo'],
  pt: ['contratada', 'contratação', 'reforço', 'anuncia', 'deixa', 'se despede', 'acerta', 'assina', 'chega'],
  fr: ['signe', 'recrue', 'rejoint', 'quitte', 'arrivée', 'transfert', 's engage', 'recrutement'],
  en: ['signs', 'joins', 'signing', 'leaves', 'departs', 'transfer', 'announces'],
  zh: ['加盟', '签约', '外援', '离队', '转会'],
  sl: ['podpisala', 'okrepitev', 'prestop', 'zapušča', 'nova igralka'],
  pl: ['podpisała', 'wzmocnienie', 'transfer', 'odchodzi', 'nowa zawodniczka'],
  tr: ['transfer', 'imza', 'kadrosuna katıldı', 'ayrıldı', 'anlaştı'],
  ro: ['a semnat', 'transfer', 'se desparte', 'întărire', 'noua jucătoare'],
};

const IDIOMA_DE_PAIS = {
  Italia: 'it', Brasil: 'pt', Portugal: 'pt', Francia: 'fr', 'Estados Unidos': 'en', China: 'zh',
  Eslovenia: 'sl', Polonia: 'pl', Turquía: 'tr', Rumania: 'ro',
};

// La prensa mexicana y la inglesa también dan la noticia: sus palabras siempre cuentan.
export function consultaRadar(j, club) {
  const idioma = IDIOMA_DE_PAIS[club?.pais] ?? 'es';
  return {
    texto: `"${j.nombre}" ${PALABRAS[idioma].slice(0, 5).join(' ')}`,
    palabras: [...new Set([...PALABRAS[idioma], ...PALABRAS.es, ...PALABRAS.en])],
  };
}

// Palabra completa: "firma" no debe salir de "confirma". El chino no separa palabras.
const tiene = (texto, palabra) => (/[一-鿿]/.test(palabra) ? texto.includes(palabra) : ` ${texto} `.includes(` ${normal(palabra)} `));

export function esFichaje(resultado, j, palabras, desde) {
  if (resultado.fecha && resultado.fecha < desde) return false;
  if (!mencionaA(resultado, j.nombre)) return false;
  const texto = normal(`${resultado.titulo ?? ''} ${resultado.contenido ?? ''}`);
  return palabras.some((p) => tiene(texto, p));
}

// Devuelve los slugs con noticias. Si ya se revisó su perfil después de la nota, no se repite.
export async function revisar(ctx) {
  const { buscador, datos, hoy, reporte } = ctx;
  if (!buscador?.noticias) return [];
  const desde = sumarDias(hoy, -DIAS_RADAR);
  const hallazgos = [];
  for (const j of datos.jugadoras.filter((x) => x.estado === 'activa')) {
    const club = j.clubId ? datos.clubes[j.clubId] : null;
    const { texto, palabras } = consultaRadar(j, club);
    let resultados;
    try {
      resultados = await buscador.noticias({ texto, desde });
    } catch (error) {
      reporte.fallo(AGENTE, `${j.nombre}: ${error.message.split('\n')[0]}`);
      if (error.sinCuota) break;
      continue;
    }
    const notas = resultados.filter((r) => esFichaje(r, j, palabras, desde));
    if (notas.length === 0) continue;
    const lista = notas.map((n) => `${n.titulo ?? 'sin título'} (${n.fecha ?? 'sin fecha'}, ${n.url})`).join('; ');
    const revisado = datos.estado.revisado[`perfil:${j.slug}`] ?? '';
    if (notas.every((n) => n.fecha && n.fecha < revisado)) {
      reporte.encontro(AGENTE, `${j.nombre}: ${lista}. Su perfil ya se revisó después.`);
      continue;
    }
    reporte.encontro(AGENTE, `${j.nombre}: ${lista}. Se revisa su perfil en esta corrida.`);
    hallazgos.push(j.slug);
  }
  return hallazgos;
}
