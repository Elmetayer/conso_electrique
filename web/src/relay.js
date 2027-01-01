// Séries publiques servies par le relais OptiWatt (prix de gros, déséquilibre).

const MAX_MONTHS = 37; // limite du relais (MARKET_MAX_MONTHS)

/** [debut, fin[ découpé par mois civil : [{ debut, fin }, …], fins exclues. */
export function monthRanges(debut, fin) {
  const out = [];
  for (let from = debut; from < fin;) {
    const [y, m] = from.split('-').map(Number);
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const to = next < fin ? next : fin;
    out.push({ debut: from, fin: to });
    from = to;
  }
  return out;
}

/**
 * Série du relais sur [debut, fin[, demandée mois par mois pour pouvoir suivre l'avancement : { points }.
 * Le relais interroge et garde déjà ENTSO-E par mois civil : le découpage n'ajoute aucun appel à ENTSO-E.
 * Un mois après l'autre, pour ne pas solliciter ENTSO-E plus vite qu'avant. `signal` arrête les mois suivants.
 */
export async function fetchMonths({ baseUrl, path, debut, fin, label, onProgress = () => {}, signal }) {
  const months = monthRanges(debut, fin);
  if (months.length > MAX_MONTHS) throw new Error(`${label} : période trop longue (3 ans maximum)`);
  const points = [];
  onProgress(0, months.length);
  for (const [i, month] of months.entries()) {
    signal?.throwIfAborted();
    let res;
    try { res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}?${new URLSearchParams(month)}`, { headers: { Accept: 'application/json' } }); }
    catch { throw new Error(`${label} : le relais est injoignable.`); }
    let body = null;
    try { body = await res.json(); } catch { /* corps non JSON */ }
    if (!res.ok) throw new Error(`${label} : ${body?.message ?? `erreur ${res.status}`}`);
    for (const p of body?.points ?? []) points.push(p);
    onProgress(i + 1, months.length);
  }
  return { points };
}
