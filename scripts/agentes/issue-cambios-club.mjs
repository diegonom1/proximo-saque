#!/usr/bin/env node
// Abre un issue por cada corrida que cambió de club a alguien directo en main, para avisar.
// Lo corre actualizar.yml después de guardar en main.

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const ARCHIVO_CAMBIOS = 'cambios-club.json';

export const tituloIssue = (cambios) => (cambios.length === 1
  ? `Cambio de club: ${cambios[0].nombre} (${cambios[0].antes} → ${cambios[0].despues})`
  : `Cambios de club: ${cambios.map((c) => c.nombre).join(', ')}`);

export const cuerpoIssue = (cambios) => [
  'La corrida aplicó directo en `main` estos cambios de club, porque los anunció el club, la liga o la federación en los últimos 30 días. El sitio ya se publicó con ellos y la misma corrida buscó los partidos del club nuevo.',
  '',
  ...cambios.map((c) => `- **${c.nombre}**: ${c.antes} → ${c.despues} ([anuncio del ${c.fecha}](${c.fuente}))`),
  '',
  'Si alguno está mal, fija el club correcto en `data/manual.json` (`"jugadoras": { "<slug>": { "clubId": "..." } }`), que gana sobre los agentes, o revierte el commit. Revísalo y cierra este issue.',
].join('\n');

// `gh` recibe los argumentos del comando y devuelve lo que imprime.
export async function avisarEnIssue(cambios, gh) {
  await gh(['issue', 'create', '--title', tituloIssue(cambios), '--body', cuerpoIssue(cambios)]);
}

async function main() {
  const texto = await readFile(ARCHIVO_CAMBIOS, 'utf8').catch(() => '');
  const cambios = texto.trim() ? JSON.parse(texto) : [];
  if (cambios.length === 0) {
    console.log('Sin cambios de club directos.');
    return;
  }
  const correr = promisify(execFile);
  await avisarEnIssue(cambios, async (argumentos) => (await correr('gh', argumentos)).stdout);
  console.log(`Issue abierto: ${tituloIssue(cambios)}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
