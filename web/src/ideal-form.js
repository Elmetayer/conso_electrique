// Affichage des tarifs trouvés par ideal.js : le meilleur ouvert, les autres repliés.
import { tariffDetail } from './rules-form.js';

const fmt = (n, d = 0) => n.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });

function card({ name, value, note, tariff, open, badge, buttons }) {
  const el = document.createElement('details');
  el.className = 'ideal-card'; el.open = open;
  el.innerHTML = '<summary><span class="ideal-name"></span><strong class="ideal-value"></strong><small></small></summary><div></div>';
  el.querySelector('.ideal-name').textContent = name;
  if (badge) { const b = document.createElement('em'); b.textContent = badge; el.querySelector('.ideal-name').append(' ', b); }
  el.querySelector('.ideal-value').textContent = value;
  el.querySelector('small').textContent = note;
  el.lastElementChild.append(tariffDetail(tariff), ...buttons.map(([label, onPick]) => {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'small'; btn.textContent = label;
    btn.addEventListener('click', () => onPick(tariff));
    return btn;
  }));
  return el;
}
const note = (text) => { const p = document.createElement('p'); p.className = 'market-note'; p.textContent = text; return p; };

/** Accise sur l'électricité des ménages, TVA comprise (€/kWh) : 30,62 €/MWh HT depuis le 1er août 2026. */
export const EXCISE = { value: 0.03062 * 1.2, since: '1er août 2026' };

/**
 * D'où vient le coût fixe ajouté à chaque prix, en lignes { label, perKWh, perYear }. `current` : facture actuelle (€)
 * sur la période, quand le coût fixe est déduit du tarif ; null s'il est saisi.
 */
export function fixedLines({ days, kwh, fixed }, current) {
  const line = (label, perKWh, part = false) => ({ label, perKWh, perYear: (perKWh * kwh / days) * 365, part });
  const out = [];
  if (current != null) out.push(line('Prix moyen que tu paies, TTC', current / kwh), line('moins le coût de marché de ces kWh, TVA comprise', fixed - current / kwh));
  out.push(line(current != null ? 'Coût fixe ajouté' : 'Coût fixe ajouté (saisi)', fixed));
  // Une répartition n'a de sens que si le coût fixe couvre au moins l'accise
  if (fixed > EXCISE.value) out.push(line(`dont accise (taxe, taux du ${EXCISE.since})`, EXCISE.value, true), line('dont acheminement (TURPE), obligations et marge du fournisseur', fixed - EXCISE.value, true));
  return out;
}

const signed = (v, digits) => `${v < 0 ? '− ' : ''}${fmt(Math.abs(v), digits)}`;
function fixedPanel(result, current, name) {
  const box = document.createElement('div');
  box.className = 'note-box strategy fixed-part';
  const title = document.createElement('p'); const strong = document.createElement('strong');
  strong.textContent = `Le coût fixe ajouté : ${fmt(result.fixed, 4)} €/kWh`;
  title.append(strong);
  const table = document.createElement('table');
  const row = (cells, tag, className = '') => {
    const tr = document.createElement('tr'); tr.className = className;
    for (const c of cells) { const x = document.createElement(tag); x.textContent = c; tr.append(x); }
    return tr;
  };
  table.append(row(['', '€/kWh', '€/an'], 'th'), ...fixedLines(result, current).map((l) => row([l.label, signed(l.perKWh, 4), signed(l.perYear)], 'td', l.part ? 'part' : '')));
  const text = document.createElement('p');
  text.textContent = `${current != null ? `Il est déduit de ${name} : c'est ce qu'il ajoute au prix de gros. ` : 'C\'est le montant que tu as saisi. '}`
    + 'Il ne dépend pas de l\'heure où tu consommes : il est donc ajouté à l\'identique à chaque prix ci-dessous, et seule la part de marché change d\'une forme à l\'autre. '
    + 'En réalité, l\'acheminement peut être moins cher en heures creuses. L\'abonnement n\'est pas compris.';
  const source = document.createElement('p'); const link = document.createElement('a');
  link.href = 'https://www.cre.fr/fileadmin/Documents/Deliberations/2026/260715_2026-147_TRVE.pdf'; link.rel = 'noopener';
  link.textContent = 'délibération CRE n° 2026-147';
  source.append('Taux de l\'accise : ', link, ' (30,62 €/MWh hors taxes).');
  box.append(title, table, text, ...(result.fixed > EXCISE.value ? [source] : []));
  return box;
}

/**
 * Bloc « Face à une autre offre » : formes de tarif de la facture la plus basse à la plus haute. `current` : facture
 * actuelle (€) ou null ; `deduced` : coût fixe déduit du tarif ; `name` : « ton tarif », avec le nom de l'offre.
 */
export function renderCheapest(el, result, { current, deduced, name }, buttons) {
  const { items, days, kwh, fixed } = result;
  const year = (v) => (v / days) * 365;
  const ref = current ?? items.find((i) => i.id === 'base').cost;
  const vs = current == null ? 'un seul prix' : name;
  const cards = items.map((it, i) => {
    const gap = year(it.cost - ref);
    return card({
      name: it.name, badge: i ? '' : 'le moins cher', open: !i, tariff: it.tariff, buttons,
      value: `${fmt(year(it.cost))} €/an`,
      note: `${Math.abs(gap) < 0.5 ? (current == null ? 'référence : un seul prix' : `comme ${name}`) : `${gap < 0 ? '−' : '+'} ${fmt(Math.abs(gap))} € par rapport à ${vs}`}`
        + ` · en moyenne ${fmt(it.cost / kwh, 4)} €/kWh = ${fmt(it.cost / kwh - fixed, 4)} de marché + ${fmt(fixed, 4)} fixe`,
    });
  });
  const gain = -year(items[0].cost - ref);
  el.replaceChildren(
    ...(fixed < 0 ? [note(`Attention : ${deduced ? `${name} est plus bas que le prix de marché de la période. Vérifie-le, ou saisis le coût fixe toi-même` : 'le coût fixe saisi est négatif'}.`)] : []),
    fixedPanel(result, deduced ? current : null, name),
    ...cards,
    note(`${days < 360 ? `Calcul sur ${fmt(days)} jours, étendu à une année. ` : ''}Sans changer tes habitudes et hors abonnement. `
      + `Les plages sont choisies après coup sur ta consommation passée : ${gain > 1 ? 'le gain affiché est donc un maximum' : 'même ainsi, aucune forme ne fait vraiment mieux'}. Ce ne sont pas des offres existantes.`),
  );
}

/** Onglet Batterie : formes de tarif de la plus proche du marché à la plus éloignée. */
export function renderPayback(el, { items, params }, { days, usual }, onPick) {
  const years = Math.round(params.warrantyYears);
  const scale = (k) => (k < 0.005 ? 'aucun écart nécessaire' : `${fmt(k, 2)} × l'écart du marché`);
  const least = items.filter((i) => i.reachable && i.id !== 'spot').sort((a, b) => a.spread - b.spread)[0];
  const cards = items.map((it, i) => card({
    name: it.name, badge: !it.reachable ? '' : [i ? '' : 'le plus proche du marché', it === least ? 'le plus petit écart en €' : ''].filter(Boolean).join(', '), open: !i, tariff: it.tariff, buttons: [['Simuler ce tarif', onPick]],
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
