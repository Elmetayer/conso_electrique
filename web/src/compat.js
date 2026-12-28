// Compléments pour les navigateurs anciens (à importer en premier).
// Array.prototype.at n'existe pas avant Safari 15.4.
if (!Array.prototype.at) {
  Object.defineProperty(Array.prototype, 'at', {
    value(i) { const n = Math.trunc(i) || 0; return this[n < 0 ? this.length + n : n]; },
    writable: true,
    configurable: true,
  });
}
