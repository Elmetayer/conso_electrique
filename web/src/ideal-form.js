// Affichage des tarifs trouvés par ideal.js : le meilleur ouvert, les autres repliés.
import { tariffDetail } from './rules-form.js';

const fmt = (n, d = 0) => n.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });

function card({ name, value, note, tariff, open, badge, button, onPick }) {
  const el = document.createElement('details');
  el.className = 'ideal-card'; el.open = open;
  el.innerHTML = '<summary><span class="ideal-name"></span><strong class="ideal-value"></strong><small></small></summary><div></div>';
  el.querySelector('.ideal-name').textContent = name;
  if (badge) { const b = document.createElement('em'); b.textContent = badge; el.querySelector('.ideal-name').append(' ', b); }
  el.querySelector('.ideal-value').textContent = value;
  el.querySelector('small').textContent = note;
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'small'; btn.textContent = button;
  btn.addEventListener('click', () => onPick(tariff));
  el.lastElementChild.append(tariffDetail(tariff), btn);
  return el;
}
const note = (text) => { const p = document.createElement('p'); p.className = 'market-note'; p.textContent = text; return p; };

/** Onglet Coût : formes de tarif de la facture la plus basse à la plus haute. `current` : facture actuelle (€) ou null. */
export function renderCheapest(el, { items, days, fixed }, current, onPick) {
  const year = (v) => (v / days) * 365;
  const ref = current ?? items.find((i) => i.id === 'base').cost;
  const cards = items.map((it, i) => {
    const gap = year(it.cost - ref);
    return card({
      name: it.name, badge: i ? '' : 'le moins cher', open: !i, tariff: it.tariff, button: 'Tester avec une batterie', onPick,
      value: `${fmt(year(it.cost))} €/an`,
      note: Math.abs(gap) < 0.5 ? (current == null ? 'référence : un seul prix' : 'comme aujourd\'hui') : `${gap < 0 ? '−' : '+'} ${fmt(Math.abs(gap))} € ${current == null ? 'par rapport à un seul prix' : 'par rapport à aujourd\'hui'}`,
    });
  });
  const gain = -year(items[0].cost - ref);
  el.replaceChildren(
    ...(fixed < 0 ? [note('Attention : ton tarif actuel est plus bas que le prix de marché de la période, taxes et réseau compris. Vérifie-le, ou saisis la part fixe toi-même.')] : []),
    ...cards,
    note(`${days < 360 ? `Calcul sur ${fmt(days)} jours, étendu à une année. ` : ''}Sans changer tes habitudes et hors abonnement. Chaque prix est le coût de marché de sa plage (TVA comprise) plus ${fmt(fixed, 4)} €/kWh de réseau, taxes et marge. `
      + `Les plages sont choisies après coup sur ta consommation passée : ${gain > 1 ? 'le gain affiché est donc un maximum' : 'même ainsi, aucune forme ne fait vraiment mieux'}. Ce ne sont pas des offres existantes.`),
  );
}

/** Onglet Batterie : formes de tarif de la plus proche du marché à la plus éloignée. */
export function renderPayback(el, { items, params }, { days, usual }, onPick) {
  const years = Math.round(params.warrantyYears);
  const scale = (k) => (k < 0.005 ? 'aucun écart nécessaire' : `${fmt(k, 2)} × l'écart du marché`);
  const least = items.filter((i) => i.reachable && i.id !== 'spot').sort((a, b) => a.spread - b.spread)[0];
  const cards = items.map((it, i) => card({
    name: it.name, badge: !it.reachable ? '' : [i ? '' : 'le plus proche du marché', it === least ? 'le plus petit écart en €' : ''].filter(Boolean).join(', '), open: !i, tariff: it.tariff, button: 'Simuler ce tarif', onPick,
    value: it.reachable ? scale(it.k) : 'ne rembourse pas',
    note: it.reachable
      ? `${fmt(it.spread, 4)} €/kWh entre le prix le plus bas et le plus haut${it.id === 'spot' ? ', en moyenne sur une journée' : ''}`
      : `au mieux ${fmt(it.total)} € en ${years} ans, avec le plus grand écart possible`,
  }));
  const best = items[0];
  const lead = document.createElement('p');
  lead.className = 'note-box strategy';
  lead.textContent = !best.reachable
    ? `Aucun tarif ne rembourse cette batterie en ${years} ans à facture égale : au mieux, elle rapporte environ ${fmt(best.total)} € pour un prix de ${fmt(params.batteryPrice)} €.`
    : best.k <= 1
      ? `Oui, un tarif calé sur le marché suffit : la batterie rapporte environ ${fmt(best.total)} € en ${years} ans, pour un prix de ${fmt(params.batteryPrice)} €.`
      : `Il faut un écart plus grand que celui du marché (${fmt(best.k, 2)} fois) : la batterie rapporte alors environ ${fmt(best.total)} € en ${years} ans, pour un prix de ${fmt(params.batteryPrice)} €. Un fournisseur aurait peu de raisons de le proposer.`;
  el.replaceChildren(lead, ...cards, note(
    `Calcul sur ${days} jours${days < 360 ? ', étendus à une année' : ''}, ${usual}. Tous ces tarifs donnent la même facture qu'aujourd'hui sans batterie (hors abonnement). « 1 × l'écart du marché » : les prix varient d'une plage à l'autre autant que le prix spot, TVA comprise. `
    + 'Le premier est vérifié avec le vieillissement de la batterie année par année, les autres sont estimés (à quelques pour cent près). Ce ne sont pas des offres existantes.'));
}
