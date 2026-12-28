import { describe, expect, it } from 'vitest';
import { pageOf } from './pages.js';

const SITE = 'https://exemple.github.io/conso_electrique/';

describe('pageOf', () => {
  it("reconnaît l'application, avec ou sans index.html, ancre ou paramètre", () => {
    for (const url of ['./', 'index.html', './?demo#import', `${SITE}#api`]) expect(pageOf(url, SITE)).toBe('app');
  });
  it('reconnaît les pages de documentation, avec ou sans ancre', () => {
    expect(pageOf('docs.html', SITE)).toBe('docs.html');
    expect(pageOf('docs.html#relais', SITE)).toBe('docs.html');
    expect(pageOf('algorithme.html', SITE)).toBe('algorithme.html');
  });
  it('laisse le navigateur suivre les autres liens', () => {
    for (const url of ['https://github.com/', 'https://exemple.github.io/', 'favicon.svg', 'autre/docs.html', 'mailto:a@b.fr']) {
      expect(pageOf(url, SITE)).toBe(null);
    }
  });
});
