// Passage de l'application à la documentation (et retour) sans recharger la page : les mesures ne vivent
// qu'en mémoire, un rechargement les effacerait. L'application reste dans le document, simplement masquée ;
// docs.html et algorithme.html restent des pages ordinaires si on les ouvre directement.

const DOC_PAGES = ['docs.html', 'algorithme.html'];

/** Page du site désignée par une URL : 'app', 'docs.html', 'algorithme.html', ou null si elle est ailleurs. */
export function pageOf(url, siteUrl) {
  const target = new URL(url, siteUrl);
  const dir = new URL('.', siteUrl);
  if (target.origin !== dir.origin || !target.pathname.startsWith(dir.pathname)) return null;
  const name = target.pathname.slice(dir.pathname.length);
  if (name === '' || name === 'index.html') return 'app';
  return DOC_PAGES.includes(name) ? name : null;
}

const loaded = (el) => new Promise((resolve, reject) => {
  el.addEventListener('load', resolve, { once: true });
  el.addEventListener('error', () => reject(new Error('Chargement impossible')), { once: true });
});
const headStyles = () => [...document.head.querySelectorAll('link[rel=stylesheet], style')];

/** @param {{ onReturn: () => void }} handlers onReturn : l'application est de nouveau affichée */
export function keepAppAcrossPages({ onReturn }) {
  const siteUrl = new URL('.', location.href).href;
  const contentOf = (doc) => [...doc.querySelectorAll('body > main, body > footer')];
  const appNodes = contentOf(document);
  const pages = new Map([['app', { nodes: appNodes, title: document.title, styles: [], scroll: 0 }]]);
  let current = 'app';
  let appUrl = location.href;
  let turn = 0; // le dernier clic l'emporte

  /** Télécharge une page de documentation et ses feuilles de style ; ses scripts sont lancés au premier affichage. */
  async function fetchPage(name) {
    const response = await fetch(new URL(name, siteUrl));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    const known = new Set([...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href));
    const styles = [...doc.querySelectorAll('link[rel=stylesheet]')]
      .map((l) => new URL(l.getAttribute('href'), siteUrl).href)
      .filter((href) => !known.has(href))
      .map((href) => Object.assign(document.createElement('link'), { rel: 'stylesheet', href, media: 'not all' }));
    const ready = Promise.all(styles.map(loaded));
    document.head.append(...styles);
    try { await ready; } catch (err) { styles.forEach((s) => s.remove()); throw err; }
    return {
      nodes: contentOf(doc).map((n) => document.importNode(n, true)),
      scripts: [...doc.querySelectorAll('script[type=module]')],
      title: doc.title, styles, scroll: 0,
    };
  }

  async function runScripts(page) {
    const before = new Set(headStyles());
    const scripts = page.scripts.map((s) => {
      const src = s.getAttribute('src');
      return Object.assign(document.createElement('script'), { type: 'module' }, src ? { src: new URL(src, siteUrl).href } : { textContent: s.textContent });
    });
    page.scripts = [];
    const done = Promise.allSettled(scripts.map(loaded));
    document.body.append(...scripts);
    await done;
    // En développement, Vite ajoute les styles par script : ils n'appartiennent eux aussi qu'à cette page
    page.styles.push(...headStyles().filter((s) => !before.has(s)));
    applyStyles();
  }

  /** Les styles propres à une page (algo.css redéfinit .card, .legend…) ne s'appliquent que lorsqu'elle est affichée. */
  function applyStyles() {
    for (const [name, page] of pages) for (const s of page.styles) s.media = name === current ? 'all' : 'not all';
  }

  function swap(name) {
    if (name === current) return;
    if (current !== 'app') pages.get(current).nodes.forEach((n) => n.remove());
    for (const n of appNodes) n.hidden = name !== 'app';
    // Placée avant l'application : document.querySelector() dans les scripts d'une page trouve d'abord ses éléments
    if (name !== 'app') appNodes[0].before(...pages.get(name).nodes);
    current = name;
    document.title = pages.get(name).title;
    for (const a of document.querySelectorAll('.topbar nav a')) {
      if (pageOf(a.href, siteUrl) === name) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    applyStyles();
    if (name === 'app') onReturn();
  }

  /** Affiche la page de `url` ; `push` = nouvelle entrée d'historique (clic), sinon retour ou avance du navigateur. */
  async function go(url, { push }) {
    const name = pageOf(url, siteUrl);
    const id = ++turn;
    if (!pages.has(name)) {
      try {
        pages.set(name, await fetchPage(name));
      } catch {
        if (id === turn) location.assign(url); // navigation ordinaire
        return;
      }
      if (id !== turn) return;
    }
    const page = pages.get(name);
    pages.get(current).scroll = lastScroll;
    if (push) {
      if (current === 'app') appUrl = location.href;
      if (name !== current) history.pushState(null, '', name === 'app' ? appUrl : url.split('#')[0]);
    }
    swap(name);
    const { hash } = new URL(url);
    window.scrollTo(0, push && name !== 'app' ? 0 : page.scroll);
    if (page.scripts?.length) await runScripts(page);
    // Navigation native vers l'ancre (défilement, :target, ouverture d'un bloc replié), une fois la page prête à y réagir
    if (push && name !== 'app' && hash && id === turn) location.replace(hash);
  }

  let lastScroll = window.scrollY;
  window.addEventListener('scroll', () => { lastScroll = window.scrollY; }, { passive: true });

  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (a.hasAttribute('download') || (a.target && a.target !== '_self')) return;
    const name = pageOf(a.href, siteUrl);
    if (!name || (a.getAttribute('href').startsWith('#'))) return; // ailleurs, ou ancre de la page affichée
    e.preventDefault();
    if (name === current && name === 'app') { turn += 1; window.scrollTo(0, 0); return; }
    go(a.href, { push: true });
  });
  window.addEventListener('popstate', () => {
    const name = pageOf(location.href, siteUrl);
    if (name !== current) go(location.href, { push: false });
    else turn += 1; // une page en cours de chargement n'est plus demandée
  });
}
