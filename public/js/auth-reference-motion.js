/* Gentle movement in the visual panel; content remains visible without JavaScript. */
(function () {
  'use strict';
  if (!window.anime || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var orb = document.querySelector('.auth-reference .auth-art-orb');
  if (!orb) return;
  window.anime.animate(orb, {
    translateY: [0, -12],
    scale: [1, 1.04],
    duration: 4200,
    ease: 'inOutSine',
    alternate: true,
    loop: true
  });
})();
