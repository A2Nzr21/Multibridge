/** @param {boolean} enabled Resolved panel motion preference. */
export function startIntro(enabled) {
  if (!enabled) return;

  const intro = document.createElement('div');
  intro.id = 'launchIntro';
  intro.setAttribute('aria-hidden', 'true');
  const mark = document.createElement('span');
  const image = new Image();
  image.alt = '';
  mark.append(image);
  const title = document.createElement('strong');
  title.dir = 'ltr';
  title.textContent = document.title;
  intro.append(mark, title);

  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  function dismiss() {
    intro.remove();
    listeners.abort();
    clearTimeout(deadline);
  }
  // Include service and image latency; skip late starts instead of covering an in-use form.
  const deadline = setTimeout(dismiss, 1450 - performance.now());
  image.addEventListener('error', dismiss, options);
  image.addEventListener(
    'load',
    () => {
      if (performance.now() > 400 || document.activeElement !== document.body) return dismiss();
      document.body.append(intro);
    },
    options,
  );
  intro.addEventListener('click', dismiss, options);
  intro.addEventListener(
    'animationend',
    (event) => {
      if (event.target === intro) dismiss();
    },
    options,
  );
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' || event.key === 'Tab') dismiss();
    },
    options,
  );
  window.addEventListener('pagehide', dismiss, options);
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', dismiss, options);
  // build.js substitutes the cropped rendition on the existing header image.
  image.src = document.getElementById('logo').getAttribute('src');
}
