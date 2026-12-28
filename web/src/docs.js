// Page de documentation : sections repliées au départ, dépliées par le sommaire, les liens internes ou le bouton.
import './style.css';

const sections = [...document.querySelectorAll('details.doc-section')];
const button = document.querySelector('[data-toggle-all]');

/** Déplie la section visée par l'adresse (ou qui contient le titre visé) et y amène la page. */
function reveal(hash) {
  const target = hash.length > 1 && document.getElementById(decodeURIComponent(hash.slice(1)));
  const section = target && target.closest('details.doc-section');
  if (!section) return;
  section.open = true;
  target.scrollIntoView();
}
window.addEventListener('hashchange', () => reveal(location.hash));
// Un second clic sur le même lien ne change pas l'adresse : la section a pu être repliée entre-temps.
document.addEventListener('click', (e) => {
  const link = e.target.closest('a[href^="#"]');
  if (link && link.hash === location.hash) reveal(link.hash);
});

function sync() {
  const anyOpen = sections.some((s) => s.open);
  button.textContent = anyOpen ? 'Tout replier' : 'Tout déplier';
  button.setAttribute('aria-expanded', String(anyOpen));
}
for (const s of sections) s.addEventListener('toggle', sync);
button.addEventListener('click', () => {
  const open = !sections.some((s) => s.open);
  for (const s of sections) s.open = open;
});

reveal(location.hash);
