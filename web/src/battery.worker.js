// Calcul du simulateur de batterie en arrière-plan (la page reste réactive).
// Messages reçus : { id, kind: 'run' | 'sweep' | 'advice', points, params, capacities?, tariff? }
// Messages envoyés : { id, progress } puis { id, result } ou { id, error }.
import './compat.js';
import { adviseTariff, simulateBattery, simulateLifetime } from './battery.js';

self.onmessage = ({ data }) => {
  const { id, kind, points, params } = data;
  try {
    if (kind === 'run') {
      const life = simulateLifetime(points, params, (p) => self.postMessage({ id, progress: p }));
      self.postMessage({ id, result: life });
    } else if (kind === 'advice') {
      self.postMessage({ id, result: adviseTariff(points, params, data.tariff, (p) => self.postMessage({ id, progress: p })) });
    } else if (kind === 'sweep') {
      const out = [];
      data.capacities.forEach((c, i) => {
        const r = simulateBattery(points, { ...params, capacityKWh: c, powerKW: c * data.powerRatio });
        out.push({ capacityKWh: c, powerKW: c * data.powerRatio, perYear: r.summary.savingsPerYear, cyclesPerDay: r.summary.cyclesPerDay });
        self.postMessage({ id, progress: (i + 1) / data.capacities.length });
      });
      self.postMessage({ id, result: out });
    }
  } catch (err) {
    self.postMessage({ id, error: err.message });
  }
};
