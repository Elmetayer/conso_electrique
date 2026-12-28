import { describe, expect, it } from 'vitest';
import { tokenPrms } from './api.js';

const jwt = (payload) => `e30.${btoa(JSON.stringify(payload)).replace(/=+$/, '')}.x`;

describe('tokenPrms', () => {
  it('lit les PRM couverts par le token', () => {
    expect(tokenPrms(jwt({ sub: ['12345678901234'] }))).toEqual(['12345678901234']);
    expect(tokenPrms(jwt({ sub: '12345678901234' }))).toEqual(['12345678901234']);
  });
  it('ne juge pas un token d’une autre forme', () => {
    for (const t of ['abc', '', 'a.b.c', jwt({}), jwt({ sub: [] }), jwt({ sub: 'compte' })]) expect(tokenPrms(t)).toBeNull();
  });
});
