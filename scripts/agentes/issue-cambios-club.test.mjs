import { describe, expect, it } from 'vitest';
import { avisarEnIssue, cuerpoIssue, tituloIssue } from './issue-cambios-club.mjs';

const MELANIE = { slug: 'melanie-parra', nombre: 'Melanie Parra', antes: 'UYBA Volley Busto Arsizio', despues: 'ChorusLife Volley Bergamo', fuente: 'https://www.legavolleyfemminile.it/news/x', fecha: '2026-11-24' };
const GRECIA = { ...MELANIE, slug: 'grecia-castro', nombre: 'Grecia Castro', antes: 'Tijuca Tênis Clube', despues: 'Gigantes de Aguascalientes' };

describe('issue de cambios de club', () => {
  it('el título nombra el cambio; con varios, a las jugadoras', () => {
    expect(tituloIssue([MELANIE])).toBe('Cambio de club: Melanie Parra (UYBA Volley Busto Arsizio → ChorusLife Volley Bergamo)');
    expect(tituloIssue([MELANIE, GRECIA])).toBe('Cambios de club: Melanie Parra, Grecia Castro');
  });
  it('el cuerpo lleva cada cambio con su anuncio y cómo corregirlo', () => {
    const cuerpo = cuerpoIssue([MELANIE]);
    expect(cuerpo).toContain('**Melanie Parra**: UYBA Volley Busto Arsizio → ChorusLife Volley Bergamo ([anuncio del 2026-11-24](https://www.legavolleyfemminile.it/news/x))');
    expect(cuerpo).toContain('data/manual.json');
  });
  it('abre un issue nuevo por corrida', async () => {
    const llamadas = [];
    await avisarEnIssue([MELANIE], async (a) => { llamadas.push(a); return ''; });
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0].slice(0, 2)).toEqual(['issue', 'create']);
  });
});
