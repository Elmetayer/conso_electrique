// Barres de progression des données lues à l'extérieur (relais, open data, offres).
//
// L'avancement est compté en morceaux reçus (mois, fichiers, tranches), jamais estimé d'après le temps écoulé.
// Quand il n'y a qu'un morceau, rien ne permet de dire où on en est : la barre défile sans se remplir.
// Partout, `onProgress(faits, total)` est appelé une première fois avec 0, puis à chaque morceau reçu.

const SHOW_AFTER = 300; // ms : un chargement plus court n'affiche rien, pour ne pas faire sauter la page

/** Part reçue (0 à 1), ou null si elle n'est pas mesurable. */
export const progressShare = (done, total) => (total > 1 ? Math.min(1, done / total) : null);

/** Barre seule : { el, set(faits, total) }. */
function createBar(label) {
  const el = document.createElement('span');
  el.className = 'progress';
  el.setAttribute('role', 'progressbar');
  el.setAttribute('aria-label', label);
  const fill = document.createElement('i');
  el.append(fill);
  const set = (done = 0, total = 0) => {
    const share = progressShare(done, total);
    el.classList.toggle('unknown', share == null);
    fill.style.width = share == null ? '' : `${share * 100}%`;
    if (share == null) el.removeAttribute('aria-valuenow'); else el.setAttribute('aria-valuenow', String(Math.round(share * 100)));
  };
  set();
  return { el, set };
}

/** Ligne d'état d'un formulaire : (message, genre, [faits, total] pendant un chargement). La barre suit le message. */
export function statusLine(el) {
  let bar = null;
  return (msg, kind = '', progress = null) => {
    el.textContent = msg;
    el.dataset.kind = kind;
    if (!progress) { bar?.el.remove(); bar = null; return; }
    if (!bar) { bar = createBar('Chargement'); el.after(bar.el); }
    bar.set(...progress);
  };
}

/**
 * Suivi de plusieurs sources à la fois dans `el` : une barre par source, avec le compte des morceaux reçus.
 * Les sources terminées restent affichées jusqu'à la dernière, puis tout disparaît.
 */
export function createTracker(el) {
  let pending = 0; let run = 0; let timer = null;
  function clear() {
    run += 1; // les chargements encore en cours n'écrivent plus rien
    pending = 0;
    clearTimeout(timer);
    timer = null;
    el.hidden = true;
    el.replaceChildren();
  }
  clear();
  return {
    clear,
    /** Lance `task(onProgress)` en affichant son avancement ; `unit` : ce qui est compté, au pluriel, ou vide. */
    async track(label, unit, task) {
      const mine = run;
      const row = document.createElement('div');
      row.className = 'progress-row';
      const name = document.createElement('span'); name.textContent = label;
      const count = document.createElement('span'); count.className = 'progress-count';
      const bar = createBar(label);
      row.append(name, count, bar.el);
      el.append(row);
      pending += 1;
      timer ??= setTimeout(() => { el.hidden = false; }, SHOW_AFTER);
      const end = (ok) => {
        if (mine !== run) return;
        row.dataset.state = ok ? 'ok' : 'error';
        count.textContent = ok ? '✓' : 'échec';
        bar.set(2, 2);
        pending -= 1;
        if (!pending) clear();
      };
      try {
        const result = await task((done, total) => {
          bar.set(done, total);
          count.textContent = total > 1 ? `${done}/${total}${unit ? ` ${unit}` : ''}` : '';
        });
        end(true);
        return result;
      } catch (err) { end(false); throw err; }
    },
  };
}
