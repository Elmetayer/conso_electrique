// Comparaison de deux tarifs sur la même consommation (bloc « Face à une autre offre »).
import { stepMinutes } from './data.js';
import { fixedPart } from './ideal.js';
import { attachTariff } from './tariff.js';

/**
 * Facture de chaque tarif sur les mesures que les deux savent chiffrer (un prix qui suit le spot demande le spot).
 * Renvoie { days, kwh, sides: [{ cost, avg, fixed }, …] } ou null ; `fixed` : ce que le tarif ajoute au coût de
 * marché (€/kWh TTC), null sans prix spot. Coûts en € sur la période, hors abonnement.
 */
export function compareTariffs(points, tariffs) {
  const priced = tariffs.map((t) => attachTariff(points, t));
  const both = points.map((_, i) => i).filter((i) => priced.every((x) => x[i].tp != null));
  if (!both.length) return null;
  const hours = stepMinutes(points) / 60;
  const energy = (i) => (points[i].v * hours) / 1000;
  const kwh = both.reduce((s, i) => s + energy(i), 0);
  if (!(kwh > 0)) return null;
  const spot = points.filter((x) => x.p != null);
  const sides = priced.map((x, k) => {
    const cost = both.reduce((s, i) => s + energy(i) * x[i].tp, 0);
    return { cost, avg: cost / kwh, fixed: spot.length ? fixedPart(spot, tariffs[k]) : null };
  });
  return { days: (both.length * hours) / 24, kwh, sides };
}
