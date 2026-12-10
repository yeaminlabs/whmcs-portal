/* Animate only decorative layers; reduced-motion users see the still image. */
(function () {
  'use strict';
  if (!window.anime || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var image = document.querySelector('.auth-reference .auth-art-image');
  var glow = document.querySelector('.auth-reference .auth-art-glow');
  if (!image || !glow) return;
  var animations = [
    window.anime.animate(image, { scale: [1.03, 1.07], duration: 9000, ease: 'inOutSine', alternate: true, loop: true }),
    window.anime.animate(glow, { opacity: [.35, .85], scale: [.85, 1.2], duration: 3200, ease: 'inOutSine', alternate: true, loop: true })
  ];
  document.addEventListener('visibilitychange', function () {
    animations.forEach(function (animation) { if (document.hidden) animation.pause(); else animation.resume(); });
  });
})();
