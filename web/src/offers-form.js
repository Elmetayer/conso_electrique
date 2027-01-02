// Bloc « Offres du marché », dans « Mon tarif » et dans le tarif testé avec une batterie : offres classées par facture annuelle, chargées à la demande.
import { offerKey } from './offer-choice.js';
import { DYNAMIC_LIST, blankDynamic, rulesOffers } from './offers-rules.js';
import { statusLine } from './progress.js';
import { fetchDynamics, fetchOffers, fetchTempo, offerCondition, offerPowers, rankOffers, yearlyUse } from './offers.js';

const frDate = (iso) => iso.split('-').reverse().join('/');
const html = (target) => `
  <h4>Offres du marché</h4>
  <p class="market-note">Options base, heures creuses et Tempo ; les offres à prix dynamique se saisissent à la main, sous la liste. « Choisir » met les prix de l'offre dans ${target}. <a href="docs.html#offres">Comment est-ce calculé ?</a></p>
  <button type="button" class="ghost small" data-load aria-expanded="false">Afficher les offres</button>
  <p class="market-note" data-status role="status"></p>
  <div data-body hidden>
    <div class="inline-controls">
      <label class="inline">Puissance souscrite <select data-kva></select></label>
      <label class="inline">Option <select data-option>
        <option value="all">toutes</option><option value="base">base</option><option value="hchp">heures creuses</option><option value="rules">Tempo</option>
      </select></label>
      <label class="inline"><input type="checkbox" data-special /> Offres à conditions (véhicule électrique, solaire, week-end)</label>
    </div>
    <p class="market-note" data-note></p>
    <div class="table-wrap offers-table"><table>
      <thead><tr><th>Offre</th><th class="num">Facture par an</th><th class="num" title="Écart avec le tarif réglementé, même option">Écart au réglementé</th></tr></thead>
      <tbody></tbody>
    </table></div>
    <button type="button" class="ghost small" data-more></button>
    <div class="note-box strategy dynamics" data-dynamics>
      <p><strong>Offres à prix dynamique : à saisir toi-même</strong></p>
      <p>Fournisseurs cités par le Médiateur national de l'énergie, relevés chaque semaine sur sa fiche. Elle ne donne pas leurs prix : ils ne sont donc pas dans la liste ci-dessus.</p>
      <ul></ul>
      <p>Pour les essayer, ouvre la grille tarifaire du fournisseur, puis « Saisir ses prix » : le prix de gros et la TVA sont posés dans ${target}. Il te reste à ajouter la part fixe par kWh, TTC : acheminement, accise et marge. Si elle change selon l'heure ou la saison, ajoute une règle. L'abonnement n'est pas compté : compare-le à part. Le calcul utilise les prix de gros passés : il ne prédit pas ta prochaine facture.</p>
    </div>
    <details data-others hidden><summary></summary><p class="market-note"></p></details>
    <p class="market-note">Source : <a href="https://comparateur-offres.energie-info.fr" rel="noopener">comparateur d'offres du Médiateur national de l'énergie</a> (energie-info.fr), relevé du <span data-date></span>, <a href="https://www.data.gouv.fr/datasets/6b01ea35f8ef12cde1145907" rel="noopener">publié par Boncourant</a> (<a href="https://www.etalab.gouv.fr/wp-content/uploads/2017/04/ETALAB-Licence-Ouverte-v2.0.pdf" rel="noopener">Licence Ouverte 2.0</a>). Couleurs et prix Tempo : RTE et CRE, via <a href="https://jourtempo.fr" rel="noopener">Jour Tempo</a> (Licence Ouverte 2.0)<span data-tempo-date></span>. Fournisseurs à prix dynamique : <a href="${DYNAMIC_LIST.url}" rel="noopener">fiche du Médiateur</a><span data-dynamics-date></span>. Tarif réglementé : <a href="https://www.data.gouv.fr/datasets/historique-des-tarifs-reglementes-de-vente-delectricite-pour-les-consommateurs-residentiels" rel="noopener">Commission de régulation de l'énergie (CRE)</a>. Liste non exhaustive. Le relevé ne dit pas si un prix est fixe ou révisable : vérifie-le, avec le prix, chez le fournisseur avant de souscrire.</p>
  </div>`;
const SHORT = 8;
const fmt = (n, d = 0) => n.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });
const node = (tag, text, className = '') => { const e = document.createElement(tag); e.textContent = text; e.className = className; return e; };

/**
 * `getPoints()` : mesures affichées ; `getRanges()` : { ranges, own } heures creuses du compteur (own : saisies
 * par l'utilisateur) ; `kva` / `onKva` : puissance retenue ; `chosen()` : repère de l'offre choisie (offerKey) ;
 * `onChoose(offre)` : reprendre ses prix dans `target`, tel qu'il est nommé à l'écran ; `onManual(nom, tarif)` : saisir à la main les prix d'un fournisseur dynamique.
 */
export function mountOffers(el, { getPoints, getRanges, kva, onKva, chosen, onChoose, onManual, target = '« Mon tarif »' }) {
  el.innerHTML = html(target);
  const $ = (name) => el.querySelector(`[data-${name}]`);
  const status = statusLine($('status'));
  let data = null; let tempo = null; let dynamics = DYNAMIC_LIST; let all = false;

  function row(o) {
    const tr = document.createElement('tr');
    const picked = offerKey(o) === chosen();
    tr.classList.toggle('picked', picked);
    const name = node('td', '');
    name.append(node('strong', o.f), document.createElement('br'),
      node('small', [o.o, { base: 'base', hchp: 'HC/HP' }[o.opt], o.detail, o.type, o.vert ? 'offre verte' : '', offerCondition(o)].filter(Boolean).join(' · ')));
    const gap = o.gap == null ? '–' : Math.abs(o.gap) < 0.5 ? 'identique' : `${o.gap < 0 ? '−' : '+'} ${fmt(Math.abs(o.gap))} €`;
    name.append(document.createElement('br'), node('small', `${o.avg != null ? `${fmt(o.avg, 4)} €/kWh en moyenne pour toi` : o.opt === 'base' ? `${fmt(o.base, 4)} €/kWh` : `HP ${fmt(o.hp, 4)} €, HC ${fmt(o.hc, 4)} €`} ; ${fmt(o.abo, 2)} €/mois`, 'muted'));
    const btn = node('button', picked ? 'Offre choisie ✓' : 'Choisir', 'ghost small');
    btn.type = 'button';
    btn.title = `Utiliser les prix de cette offre dans ${target}`;
    btn.setAttribute('aria-label', `${picked ? 'Offre choisie' : 'Choisir'} : ${o.f}, ${o.o}`);
    btn.addEventListener('click', () => { fold(); onChoose(o); });
    name.append(document.createElement('br'), btn);
    tr.append(name, node('td', `${fmt(o.bill.total)} €`, 'num'), node('td', gap, 'num'));
    return tr;
  }

  /** Fournisseurs dynamiques cités par le Médiateur : leurs prix sont à saisir par l'utilisateur. */
  function renderDynamics() {
    $('dynamics').querySelector('ul').replaceChildren(...dynamics.fournisseurs.map((f) => {
      const li = document.createElement('li');
      const link = node('a', 'voir son offre'); link.href = f.site; link.rel = 'noopener';
      const btn = node('button', 'Saisir ses prix', 'ghost small');
      btn.type = 'button';
      btn.setAttribute('aria-label', `Saisir les prix de ${f.nom}`);
      btn.addEventListener('click', () => { fold(); onManual(f.nom, blankDynamic(f.nom)); });
      li.append(node('strong', f.nom), ' (', link, ') ', btn);
      return li;
    }));
    $('dynamics-date').textContent = `, ${dynamics.maj ? `mise à jour le ${frDate(dynamics.maj)}, ` : ''}lue le ${frDate(dynamics.lu)}`;
  }

  function render() {
    const points = getPoints();
    if (!data || !points?.length) return;
    if ([...$('kva').options].some((x) => Number(x.value) === kva())) $('kva').value = String(kva()); // changée dans l'autre liste
    const { ranges, own } = getRanges();
    const use = yearlyUse(points, ranges);
    if (!use) return;
    const extra = rulesOffers(data, tempo, { kva: Number($('kva').value), points });
    const { offers } = rankOffers(data, { kva: Number($('kva').value), use, extra, option: $('option').value, special: $('special').checked });
    el.querySelector('tbody').replaceChildren(...(all ? offers : offers.slice(0, SHORT)).map(row));
    $('more').hidden = offers.length <= SHORT;
    $('more').textContent = all ? 'Réduire la liste' : `Voir les ${offers.length} offres`;
    $('note').textContent = `Sur ${fmt(use.kwh)} kWh par an, dont ${fmt(use.hcShare * 100)} % en heures creuses${own ? '' : ' (22 h – 6 h par défaut : indique les tiennes dans « Mon tarif », option heures creuses)'}.`
      + (use.days < 360 ? ` Estimation étendue à une année à partir de ${fmt(use.days)} jours : une période d'hiver ou d'été la fausse nettement si tu te chauffes à l'électricité, et surtout pour Tempo, dont les jours chers tombent en hiver.` : '');
    const others = (data.autres ?? []).filter((o) => !extra.some((e) => e.f === o.f && e.o === o.o));
    $('others').hidden = !others.length;
    $('others').firstElementChild.textContent = `${others.length} offres non comparées (week-end, saisons…)`;
    $('others').lastElementChild.textContent = `Leur prix n'est pas dans nos sources, souvent parce qu'il change selon le jour ou la saison : ${others.map((o) => `${o.f} ${o.o}`).join(' ; ')}.`;
    $('date').textContent = frDate(data.releve);
    $('tempo-date').textContent = tempo ? `, barème du ${frDate(tempo.effet)}` : ' : indisponibles pour le moment';
  }

  function toggle(open) {
    $('body').hidden = !open;
    $('load').textContent = open ? 'Masquer les offres' : 'Afficher les offres';
    $('load').setAttribute('aria-expanded', String(open));
  }
  /** Le choix est fait : la liste se replie, avant que l'appelant ne fasse défiler jusqu'au tarif rempli. */
  const fold = () => { all = false; toggle(false); };
  $('load').addEventListener('click', async () => {
    if (data) { toggle($('body').hidden); return; }
    $('load').disabled = true;
    let done = 0; let failed = false;
    const files = [fetchOffers(), fetchTempo(), fetchDynamics()];
    const show = () => status('Chargement des offres…', '', [done, files.length]);
    show();
    for (const f of files) f.then(() => { done += 1; if (done < files.length && !failed) show(); }, () => { failed = true; });
    try {
      let list;
      [data, tempo, list] = await Promise.all(files);
      dynamics = list ?? DYNAMIC_LIST;
      renderDynamics();
      const powers = offerPowers(data);
      $('kva').replaceChildren(...powers.map((p) => new Option(`${p} kVA`, String(p))));
      $('kva').value = String(powers.includes(kva()) ? kva() : powers.includes(6) ? 6 : powers[0]);
      toggle(true);
      status('');
      render();
    } catch (err) {
      status(err.message, 'error');
    }
    $('load').disabled = false;
  });
  $('kva').addEventListener('change', () => { onKva(Number($('kva').value)); render(); });
  for (const n of ['option', 'special']) $(n).addEventListener('change', render);
  $('more').addEventListener('click', () => { all = !all; render(); });
  return { render };
}
