import { strings } from './strings.js';
const $ = (id) => document.getElementById(id),
  all = (q) => [...document.querySelectorAll(q)];
const source = ['gmod', 'tf2', 'cs2', 'l4d2', 'svencoop'];
const sunshine = 'tcp:47984,tcp:47989,tcp:48010,udp:47998,udp:47999,udp:48000,udp:48002,udp:48010';
const drafts = { host: {}, client: {} },
  friends = new Map();
const dismissed = new Set();
let detected = [],
  invitePreset = false;
function dismissMatches() {
  for (const id of detected) dismissed.add(id);
  $('suggestions').hidden = true;
}
$('dismiss').onclick = dismissMatches;
function showMatches() {
  const choices = detected.filter((id) => id !== game.id && !dismissed.has(id));
  const hide =
    !choices.length ||
    !ready ||
    active() ||
    busy ||
    invitePreset ||
    game.id === 'custom' ||
    !!$('invite').value;
  $('suggestions').hidden = hide;
  if (hide) return;
  $('question').textContent = tr(choices.length === 1 ? 'detected' : 'detectedMany');
  const key = choices.join(',');
  if ($('matches').dataset.choices === key) return;
  $('matches').dataset.choices = key;
  $('matches').replaceChildren(
    ...choices.map((id) => {
      const button = document.createElement('button');
      button.dataset.suggest = id;
      button.dir = 'ltr';
      button.textContent = title(games.find((g) => g.id === id));
      button.onclick = () => {
        if (active() || busy || invitePreset) return;
        dismissMatches();
        selectGame(id);
        $('game').focus({ preventScroll: true });
      };
      return button;
    }),
  );
}
function watchGames() {
  const desktop = window.chrome?.webview;
  if (!desktop) return;
  desktop.addEventListener('message', ({ data }) => {
    if (typeof data !== 'string' || !data.startsWith('games:')) return;
    const ids = new Set(data.slice(6).split(','));
    detected = games.filter((g) => g.id !== 'custom' && ids.has(g.id)).map((g) => g.id);
    showMatches();
  });
  function checkGames() {
    if (!active() && !busy && !invitePreset && !$('invite').value && game.id !== 'custom') {
      desktop.postMessage('running-games');
    }
  }
  window.addEventListener('focus', checkGames);
  checkGames();
}
const owner = (() => {
  try {
    return (sessionStorage.mbOwner ||= crypto.randomUUID());
  } catch {
    return crypto.randomUUID();
  }
})();
let sessionId = null,
  synchronized = false;
function saved(k) {
  try {
    return localStorage.getItem('mb.' + k);
  } catch {
    return null;
  }
}
function save(k, v) {
  try {
    localStorage.setItem('mb.' + k, v);
  } catch {}
}
let lang = window.__mbLang || saved('langUser') || 'en',
  mode = saved('role') === 'join' ? 'client' : 'host';
let state = 'stopped',
  bind = 'local',
  game,
  games,
  lanIp = '',
  busy = false,
  ready = false,
  parsing = 0,
  timer,
  noticeKey = '',
  selected = 0,
  options = [];
const tr = (k) => strings[k][lang === 'fa' ? 1 : 0],
  title = (g) => (g.id === 'custom' ? tr('custom') : g.title);
const hosting = () => mode === 'host',
  active = () => state !== 'stopped';
const desktop = window.chrome?.webview;
const updateLabels = {
  offer: 'updateOffer',
  downloading: 'updateDownloading',
  staged: 'updateStaged',
  failed: 'updateFailed',
};
let updateView = null;
function renderUpdate() {
  const group = $('updates');
  const focused = group.contains(document.activeElement);
  group.hidden = !ready || active() || busy || !updateView;
  if (group.hidden) {
    if (focused && ready && !active() && !busy) $('game').focus();
    return;
  }
  const { phase, version, percent } = updateView;
  const message = tr(updateLabels[phase]).replace('{version}', `\u2066${version}\u2069`);
  if ($('updateStatus').textContent !== message) $('updateStatus').textContent = message;
  const choice = phase === 'offer' || phase === 'failed';
  $('updateNow').textContent = tr(phase === 'failed' ? 'updateRetry' : 'updateNow');
  $('updateNow').hidden = $('updateLater').hidden = !choice;
  $('updateCancel').hidden = choice;
  $('updateTransfer').hidden = phase !== 'downloading';
  $('updateProgress').value = percent;
  $('updatePercent').textContent = `${percent}%`;
  if (focused && !group.contains(document.activeElement)) $('updateStatus').focus();
}
desktop?.addEventListener('message', ({ data }) => {
  if (!ready || active() || typeof data !== 'string' || !data.startsWith('update:')) return;
  const match = /^update:(offer|downloading|failed|staged):(\d{1,5}\.\d{1,5}\.\d{1,5}):(\d{1,2}|100)$/.exec(data);
  updateView = match ? { phase: match[1], version: match[2], percent: Number(match[3]) } : null;
  renderUpdate();
});
for (const [id, action] of [['updateNow', 'update'], ['updateLater', 'later'], ['updateCancel', 'cancel']]) {
  $(id).onclick = (event) => {
    if (!event.isTrusted || $('updates').hidden || $(id).hidden) return;
    desktop.postMessage(action);
  };
}
const ports = () => (game.id === 'custom' ? $('ports').value.trim() : game.ports);
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const root = document.documentElement;
let connectedBefore = false;
let spin;
function motionLabel() {
  const enabled = root.classList.contains('motion');
  $('motion').setAttribute('aria-pressed', String(enabled));
  $('motion').querySelector('span').textContent = tr(enabled ? 'motionOn' : 'motionOff');
  $('spin').title = $('spin').ariaLabel = tr('spin');
}
function setMotion(enabled) {
  root.classList.toggle('motion', enabled);
  if (!enabled) spin?.cancel();
  motionLabel();
}
function rotateLogo(direction = 1) {
  spin?.cancel();
  const angle = (lang === 'fa' ? -1 : 1) * direction * 360;
  spin = $('spin').animate([
    { transform: 'perspective(340px) rotateY(0deg)' },
    { transform: `perspective(340px) rotateY(${angle / 2}deg) scale(1.08)` },
    { transform: `perspective(340px) rotateY(${angle}deg)` },
  ], { duration: 560, easing: 'cubic-bezier(.35,0,.18,1)' });
}
// Store an explicit override only while the OS preference stays the same.
const systemMotion = () => (reduced.matches ? 'reduce' : 'full');
setMotion(saved('motionOverride') === systemMotion() ? reduced.matches : !reduced.matches);
reduced.onchange = () => {
  save('motionOverride', '');
  setMotion(!reduced.matches);
};
$('motion').onclick = () => {
  setMotion(!root.classList.contains('motion'));
  save('motionOverride', root.classList.contains('motion') === reduced.matches ? systemMotion() : '');
  if (root.classList.contains('motion')) rotateLogo();
};
$('spin').onclick = () => rotateLogo();
document.addEventListener('pointermove', (event) => {
  if (!root.classList.contains('motion') || event.pointerType === 'touch') return;
  const button = event.target.closest('button:enabled:not(.mark)');
  if (!button) return;
  const rect = button.getBoundingClientRect();
  button.style.setProperty('--x', `${event.clientX - rect.left}px`);
  button.style.setProperty('--y', `${event.clientY - rect.top}px`);
});

function sessionView() {
  if (!ready && active()) return ['unknown', 'unavailable', 'stop'];
  if (!active()) return ['stopped', '', hosting() ? 'startHost' : 'startJoin'];
  if (state === 'starting') {
    if (hosting()) return ['preparing', 'preparingHint', 'cancel'];
    if (connectedBefore) return ['reconnecting', 'reconnectHint', 'cancel'];
    return ['starting', 'connectingHint', 'cancel'];
  }
  if (state === 'waiting') return ['waiting', 'waitingHint', 'stopHost'];
  return ['running', hosting() ? 'hostingHint' : 'playingHint', hosting() ? 'stopHost' : 'disconnect'];
}
function renderSession() {
  const [heading, hint, action] = sessionView();
  const phase = !ready && active() ? 'unknown' : state;
  const changed = $('session').dataset.phase !== phase;
  $('setup').hidden = active();
  $('session').hidden = !active();
  $('status').dataset.state = phase;
  const label = tr(heading);
  if ($('status').textContent !== label) $('status').textContent = label;
  $('runLabel').textContent = tr(busy ? 'busy' : action);
  $('traffic').hidden = phase !== 'running';
  $('clients').hidden = phase !== 'running' || !hosting();
  $('destination').hidden = phase !== 'running' || hosting();
  if (changed) {
    $('session').dataset.phase = phase;
    $('manual').hidden = true;
    $('copyText').value = '';
    if (active()) $('secret').type = 'password';
  }
  if (!active()) {
    $('sessionTitle').textContent = '';
    $('command').value = '';
    $('bedrockAddress').value = '';
    return;
  }
  $('roleName').textContent = tr(hosting() ? 'host' : 'join');
  $('sessionGame').textContent = title(game);
  $('sessionTitle').textContent = label;
  $('sessionHint').textContent = tr(hint);
}
function notice(key = '') {
  noticeKey = key;
  $('notice').textContent = key ? tr(key) : '';
  $('notice').classList.toggle('success', key === 'copied');
}
async function request(route, body) {
  const result = await fetch(
    '/api/' + route,
    body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {},
  );
  if (!result.ok) throw Error('Request failed');
  return result.json();
}
async function perform(action) {
  if (busy) return;
  busy = true;
  notice();
  render();
  try {
    await action();
  } catch {
    notice('failed');
  } finally {
    busy = false;
    render();
  }
}
function render() {
  const locked = busy || active();
  for (const el of all('#setup input,#setup textarea,#setup button')) el.disabled = locked;
  renderSession();
  renderUpdate();
  for (const b of all('[data-mode]')) b.setAttribute('aria-pressed', b.dataset.mode === mode);
  for (const b of all('[data-bind]')) b.setAttribute('aria-pressed', b.dataset.bind === bind);
  $('intro').textContent = tr(hosting() ? 'hosting' : 'joining');
  showMatches();
  $('joinBox').hidden = $('bindBox').hidden = hosting();
  $('gen').hidden = $('copy').hidden = !hosting();
  $('copy').disabled = busy || !ready || (active() && !synchronized);
  $('show').disabled = $('copyText').disabled = false;
  $('show').textContent = tr($('secret').type === 'password' ? 'show' : 'hide');
  $('noSecret').hidden = !$('bridgeId').value.trim() || !!$('secret').value;
  $('custom').hidden = game.id !== 'custom';
  $('ipBox').hidden = bind !== 'vlan';
  $('exposure').hidden = hosting() || bind === 'local';
  $('portList').textContent = game.id === 'preset' ? sunshine : ports();
  $('edit').hidden = game.id === 'custom';
  $('run').disabled = busy || !ready;
  $('run').classList.toggle('stop', active());
  if (!$('destination').hidden) {
    const ip = bind === 'vlan' ? $('ip').value : bind === 'lan' && lanIp ? lanIp : '127.0.0.1';
    const kind = game.id === 'preset' ? 'moon' : source.includes(game.id) ? 'source' : 'address';
    const minecraft = game.id === 'minecraft';
    $('instruction').textContent = minecraft ? 'Minecraft Java' : tr(kind);
    $('bedrock').hidden = !minecraft;
    $('bedrockAddress').value = minecraft ? `${ip}:19132` : '';
    $('command').value =
      kind === 'moon'
        ? ip
        : (kind === 'source' ? 'connect ' : '') + ip + ':' + ports().split(',')[0].trim().split(':')[1];
  }
}
function selectGame(id, custom = '') {
  game = games.find((g) => g.id === id) || games[0];
  $('ports').value = custom;
  bind = source.includes(game.id) ? 'vlan' : 'local';
  $('ip').value = lanIp;
  closeList();
  render();
}
function closeList() {
  $('games').hidden = true;
  $('game').setAttribute('aria-expanded', 'false');
  $('game').removeAttribute('aria-activedescendant');
  $('game').value = title(game);
}
function list(query = '') {
  options = games.filter((g) => title(g).toLowerCase().includes(query.trim().toLowerCase()));
  selected = Math.max(0, options.indexOf(game));
  $('games').replaceChildren(
    ...options.map((g, i) => {
      const item = document.createElement('div');
      item.id = 'option' + i;
      item.setAttribute('role', 'option');
      item.textContent = title(g);
      item.onmousedown = (e) => e.preventDefault();
      item.onclick = () => {
        dismissMatches();
        invitePreset = false;
        selectGame(g.id);
        $('game').blur();
      };
      return item;
    }),
  );
  if (!options.length) $('games').textContent = tr('empty');
  $('game').setAttribute('aria-expanded', 'true');
  $('games').hidden = false;
  highlight();
}
function highlight() {
  all('#games [role=option]').forEach((el, i) => el.setAttribute('aria-selected', i === selected));
  if (options.length) {
    $('game').setAttribute('aria-activedescendant', 'option' + selected);
    $('option' + selected).scrollIntoView({ block: 'nearest' });
  }
}
$('game').onclick = () => {
  $('game').select();
  list();
};
$('game').onfocus = () => $('game').select();
$('game').oninput = (e) => list(e.target.value);
$('game').onblur = closeList;
$('game').onkeydown = (e) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Escape'].includes(e.key)) return;
  e.preventDefault();
  if (e.key === 'Escape') return closeList();
  if ($('games').hidden) return list();
  if (!options.length) return;
  if (e.key === 'Enter') {
    dismissMatches();
    invitePreset = false;
    return selectGame(options[selected].id);
  }
  selected = {
    Home: 0,
    End: options.length - 1,
    ArrowDown: (selected + 1) % options.length,
    ArrowUp: (selected + options.length - 1) % options.length,
  }[e.key];
  highlight();
};
function changeRole(next) {
  if (mode === next) return;
  parsing++;
  drafts[mode] = {
    invitePreset,
    id: $('bridgeId').value,
    secret: $('secret').value,
    game: game.id,
    ports: ports(),
    bind,
    ip: $('ip').value,
  };
  mode = next;
  save('role', hosting() ? 'host' : 'join');
  const draft = drafts[mode];
  invitePreset = !!draft.invitePreset;
  $('bridgeId').value = draft.id || '';
  $('secret').value = draft.secret || '';
  $('secret').type = 'password';
  $('invite').value = '';
  $('manual').hidden = true;
  notice();
  selectGame(draft.game || game.id, draft.ports || '');
  bind = draft.bind || bind;
  $('ip').value = draft.ip || lanIp;
  render();
}
async function parse() {
  invitePreset = false;
  const seq = ++parsing,
    text = $('invite').value.trim();
  $('bridgeId').value = '';
  $('secret').value = '';
  notice();
  render();
  if (!text) return;
  try {
    const info = await request('invite/parse', { text });
    if (seq !== parsing || hosting() || active()) return;
    if (!info.bridgeId || info.kind === 'error') return notice('badInvite');
    $('bridgeId').value = info.bridgeId;
    $('secret').value = info.secret || '';
    if (info.game || info.ports) {
      invitePreset = true;
      const match = games.find((g) => g.id === info.game);
      selectGame(
        !match || (info.ports && info.ports !== match.ports) ? 'custom' : info.game,
        info.ports,
      );
    } else notice('legacy');
    $('invite').value = '';
    render();
  } catch {
    if (seq === parsing) notice('badInvite');
  }
}
async function generate() {
  const pair = await request('genid', {});
  $('bridgeId').value = pair.bridgeId;
  $('secret').value = pair.secret;
}
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    notice('copied');
  } catch {
    $('manual').hidden = false;
    $('copyText').value = text;
    $('copyText').select();
  }
}
async function submit(inviteOnly) {
  if (hosting() && !$('bridgeId').value.trim()) await generate();
  const cfg = {
    mode,
    bridgeId: $('bridgeId').value.trim(),
    secret: $('secret').value.trim(),
    game: game.id,
    ports: ports(),
    preset: game.id === 'preset',
    bind: hosting() ? 'local' : bind,
    vlanIp: $('ip').value.trim(),
  };
  if (
    !cfg.bridgeId ||
    [cfg.bridgeId, cfg.secret].some((s) => s.startsWith('--')) ||
    (!cfg.preset &&
      !cfg.ports
        .split(',')
        .every(
          (p) =>
            /^(tcp|udp):\d{1,5}$/i.test(p.trim()) && +p.split(':')[1] > 0 && +p.split(':')[1] <= 65535,
        ))
  )
    return notice('invalid');
  if (inviteOnly) return copy((await request('invite', cfg)).invite);
  if (cfg.bind === 'vlan' && !cfg.vlanIp) {
    $('network').open = true;
    return notice('badIp');
  }
  try {
    await request('start', { ...cfg, owner });
  } catch {
    if (cfg.bind !== 'vlan') throw Error('start');
    $('network').open = true;
    notice('badIp');
  }
}
for (const b of all('[data-mode]')) b.onclick = () => {
  if (b.dataset.mode === mode) return;
  changeRole(b.dataset.mode);
  if (root.classList.contains('motion')) rotateLogo(hosting() ? -1 : 1);
};
for (const b of all('[data-bind]'))
  b.onclick = () => {
    bind = b.dataset.bind;
    render();
  };
$('edit').onclick = () => {
  const oldBind = bind;
  selectGame('custom', $('portList').textContent);
  bind = oldBind;
  render();
  $('ports').focus();
};
$('show').onclick = () => {
  $('secret').type = $('secret').type === 'text' ? 'password' : 'text';
  render();
};
$('gen').onclick = () => perform(generate);
$('copy').onclick = () => perform(() => submit(true));
$('copyCommand').onclick = () => copy($('command').value);
$('copyBedrock').onclick = () => copy($('bedrockAddress').value);
$('invite').oninput = parse;
$('paste').onclick = async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (!active() && !hosting()) {
      $('invite').value = text;
      await parse();
    }
  } catch {
    $('invite').focus();
    notice('clipboard');
  }
};
for (const id of ['bridgeId', 'secret', 'ports', 'ip'])
  $(id).oninput = () => {
    parsing++;
    notice();
    $('manual').hidden = true;
    render();
  };
$('run').onclick = () => perform(() => (active() ? request('stop', {}) : submit(false)));
$('clear').onclick = () => {
  $('log').textContent = '';
};
async function resume(event) {
  sessionId = event.sessionId;
  synchronized = false;
  parsing++;
  changeRole(event.mode);
  $('bridgeId').value = $('secret').value = '';
  $('secret').type = 'password';
  selectGame(event.preset ? 'preset' : event.game || 'custom', event.ports || '');
  bind = event.bind || 'local';
  $('ip').value = event.vlanIp || lanIp;
  render();
  try {
    const pair = await request('resume', { sessionId, owner });
    if (sessionId !== event.sessionId) return;
    $('bridgeId').value = pair.bridgeId;
    $('secret').value = pair.secret;
    synchronized = true;
    render();
  } catch {
    if (sessionId === event.sessionId) notice('otherWindow');
  }
}
// Claim the window before loading optional assets, even if setup is restored or the import fails.
function claimLaunch() {
  if (!window.chrome?.webview) return false;
  try {
    if (sessionStorage.getItem('mb.launched')) return false;
    sessionStorage.setItem('mb.launched', '1');
    return !document.wasDiscarded && performance.getEntriesByType('navigation')[0]?.type === 'navigate';
  } catch {
    return false;
  }
}
let launchPending = claimLaunch();
function onEvent({ data }) {
  const event = JSON.parse(data);
  if (launchPending && (event.type === 'state' || event.type === 'session')) {
    launchPending = false;
    if (event.type === 'state' && event.state === 'stopped') {
      import('./intro.js')
        .then(({ startIntro }) => startIntro(ready && !active() && root.classList.contains('motion')))
        .catch(() => {}); // Optional artwork must never interrupt setup.
    }
  }
  if (event.type === 'session') return resume(event);
  if (event.type === 'state') {
    if (ready && state === event.state && (!event.mode || event.mode === mode)) return;
    const syncUpdates = !ready || (active() && event.state === 'stopped');
    if (event.state !== 'stopped') updateView = null;
    ready = true;
    if (event.state === 'running') connectedBefore = true;
    if (event.state === 'stopped') {
      connectedBefore = false;
      friends.clear();
      $('clients').replaceChildren();
      $('traffic').textContent = '';
      sessionId = null;
      synchronized = false;
    }
    if (event.mode && event.mode !== mode) changeRole(event.mode);
    if (state !== event.state) {
      if (event.state !== 'running') $('traffic').textContent = '';
      if (state === 'stopped' || event.state === 'stopped') window.scrollTo(0, 0);
      clearTimeout(timer);
      if (noticeKey !== 'failed' || event.state !== 'stopped') notice();
      if (event.state === 'starting' && !hosting()) timer = setTimeout(() => notice('retry'), 60000);
    }
    state = event.state;
    render();
    if (syncUpdates) desktop?.postMessage('ready');
  } else if (event.type === 'metrics') {
    if (state !== 'running') return;
    $('traffic').textContent =
      `TCP ${event.tcp} · UDP ${event.udp}   ↑ ${event.up}  ↓ ${event.down}` +
      (event.rtt == null ? '' : `   ${event.rtt} ms`);
  } else if (event.type === 'log') {
    const el = $('log');
    el.textContent = (el.textContent + event.line + '\n').slice(-32000);
    el.scrollTop = el.scrollHeight;
    if (event.line.includes('rejected this invite')) {
      clearTimeout(timer);
      notice('rejected');
    }
    if (/ERROR|bridge stopped/.test(event.line)) notice('failed');
  } else if (event.type === 'client') {
    if (event.ev === 'reset') friends.clear();
    else if (event.ev === 'down') friends.delete(event.key);
    else friends.set(event.key, event);
    $('clients').replaceChildren(
      ...[...friends.values()].map((f) => {
        const el = document.createElement('div');
        el.dir = 'ltr';
        el.textContent =
          (f.name || f.key.slice(0, 8)) + ' · ' + (f.ms == null ? tr('starting') : f.ms + ' ms');
        return el;
      }),
    );
  }
}
function language(value) {
  lang = value === 'fa' ? 'fa' : 'en';
  motionLabel();
  const root = document.documentElement;
  root.lang = lang;
  root.dir = lang === 'fa' ? 'rtl' : 'ltr';
  $('language').textContent = lang === 'fa' ? 'English' : 'فارسی';
  $('language').hidden = !!window.__mbLang;
  for (const el of all('[data-text]')) el.textContent = tr(el.dataset.text);
  if (game) {
    closeList();
    notice(noticeKey);
    render();
  }
}
window.applyMbLang = language;
window.applyMbTheme = (t) => {
  const root = document.documentElement;
  for (const k of ['bg', 'panel', 'card', 'field', 'fg', 'mut', 'acc', 'line'])
    if (t[k]) root.style.setProperty('--' + k, t[k]);
  root.classList.toggle('light', !!t.light);
};
$('language').onclick = () => {
  language(lang === 'fa' ? 'en' : 'fa');
  save('langUser', lang);
};
language(lang);
if (window.__mbTheme) window.applyMbTheme(window.__mbTheme);
try {
  [games, { ip: lanIp }] = await Promise.all([
    fetch('/games.json').then((r) => r.json()),
    request('lan'),
  ]);
  lanIp = lanIp || '';
  selectGame('preset');
  watchGames();
  const events = new EventSource('/api/events');
  events.onmessage = onEvent;
  events.onopen = () => {
    notice();
    render();
  };
  events.onerror = () => {
    launchPending = false;
    ready = false;
    updateView = null;
    desktop?.postMessage('cancel');
    notice('unavailable');
    render();
  };
} catch {
  notice('unavailable');
}
