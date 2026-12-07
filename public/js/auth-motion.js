/* Auth shell motion (login, register, password pages). Uses anime.js v4 (window.anime).
   Skipped entirely when the user prefers reduced motion; content stays visible. */
(function () {
  'use strict';
  var anime = window.anime;
  if (!anime || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var formItems = '.auth .login-card > .login-head, .auth .login-card > .login-toggle, ' +
    '.auth .login-card > form > *, .auth .login-card > .login-divider, .auth .login-card > .login-or, ' +
    '.auth .login-card > .google-wrap, .auth .login-card > .login-alt, ' +
    '.auth .login-card > .alert, .auth > form > *';
  var items = document.querySelectorAll(formItems);
  if (items.length) anime.set(items, { opacity: 0 });

  // Card and scene enter first, then the form fields follow in sequence.
  anime.animate('.auth-inner', { opacity: [0, 1], translateY: [24, 0], duration: 900, ease: 'outExpo' });
  anime.animate('.as-tv-wrap', { translateY: [60, 0], opacity: [0, 1], duration: 1200, ease: 'outBack', delay: 250 });
  if (items.length) {
    anime.animate(formItems, {
      opacity: [0, 1],
      translateY: [16, 0],
      duration: 700,
      ease: 'outQuart',
      delay: anime.stagger(70, { start: 180 }),
    });
  }

  // Scene: gentle loops.
  anime.animate('.as-tv', { translateY: [0, -10], duration: 3400, ease: 'inOutSine', alternate: true, loop: true, delay: 1450 });
  anime.animate('.as-sun', { scale: [0.94, 1.06], opacity: [0.82, 1], duration: 4200, ease: 'inOutSine', alternate: true, loop: true });
  anime.animate('.as-screen-glow', { opacity: [0.08, 0.34], duration: 1700, ease: 'inOutQuad', alternate: true, loop: true });
  anime.animate('.as-cloud', { translateX: [-14, 14], duration: 7000, ease: 'inOutSine', alternate: true, loop: true, delay: anime.stagger(1200) });
})();
