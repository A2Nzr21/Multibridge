"""Isolated launch checks: ephemeral loopback, headless browser, fake WebView and clipboard."""

import json
import os
import subprocess
import unittest
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


SERVER = """
const gui = require('./gui')._test;
if (process.argv[1] === 'restore') {
  gui.setCfg({ mode: 'host', game: 'terraria', sessionId: 'test-session' });
  gui.ingest(Buffer.from('multibridge running\\n'));
}
gui.server.listen(0, '127.0.0.1', () => console.log(gui.server.address().port));
"""

RECORDS = r"""
const { EventEmitter } = require('events');
let child;
require('child_process').spawn = () => child = Object.assign(new EventEmitter(), {
  stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { return true; }
});
process.stdin.resume = () => {}; // No launcher input pipe in this fixture.
const gui = require('./gui');
const { server } = gui._test;
const listen = server.listen.bind(server);
server.listen = (_, host, done) => listen(0, host, done);
const lines = [];
console.log = line => lines.push(line);
server.once('listening', async () => {
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const post = (route, body = {}) => fetch(url + 'api/' + route, { method: 'POST', body: JSON.stringify(body) });
  const start = (mode) => post('start', { mode, bridgeId: 'fixture', preset: true });
  await start('host');
  child.stdout.emit('data', Buffer.from('multibridge running\nCLIENT ping aa 3 Bob\n'));
  await post('stop');
  const premature = lines.at(-1) === 'MB_STATE:stopped';
  child.emit('exit', 0);
  await start('client');
  child.stdout.emit('data', Buffer.from('heartbeat ok\nlink lost\n'));
  child.emit('exit', 0);
  const update = await post('update');
  process.stdout.write(JSON.stringify({url, lines, premature, status: update.status}));
  server.close();
});
gui.startGui();
"""


class RecordTests(unittest.TestCase):
    def test_only_desktop_reports_bridge_lifetime_after_url(self):
        for desktop in ('1', '0'):
            with self.subTest(desktop=desktop):
                fixture = subprocess.run(
                    ['node', '-e', RECORDS], cwd=Path(__file__).resolve().parents[1],
                    env={**os.environ, 'MB_DESKTOP': desktop}, stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE, text=True, timeout=10, check=True,
                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                )
                result = json.loads(fixture.stdout)
                self.assertEqual(result['status'], 404)
                self.assertFalse(result['premature'])
                expected = ['Multibridge listening at ' + result['url']]
                if desktop == '1':
                    expected += ['MB_STATE:' + state for state in (
                        'stopped', 'starting', 'waiting', 'running', 'stopped',
                        'starting', 'running', 'starting', 'stopped')]
                self.assertEqual(result['lines'], expected)


OBSERVE = """
Object.defineProperty(navigator, 'clipboard', {value: {
  writeText: async text => { window.copied = text; }, readText: async () => window.copied || ''
}});
window.EventSource = class extends EventSource {
  constructor(...args) { super(...args); window.stream = this; }
};
window.launch = {count: 0};
new MutationObserver(records => {
  for (const change of records) {
    for (const node of change.addedNodes) {
      if (node.id === 'launchIntro') {
        launch.count++;
        launch.start = performance.now();
      }
    }
    for (const node of change.removedNodes) {
      if (node.id === 'launchIntro') launch.end = performance.now();
    }
  }
}).observe(document, {subtree: true, childList: true});
"""


class LaunchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        driver = sync_playwright().start()
        cls.addClassCleanup(driver.stop)
        cls.browser = driver.chromium.launch(
            headless=True, executable_path=os.getenv('MB_BROWSER'), args=['--disable-gpu']
        )
        cls.addClassCleanup(cls.browser.close)

    def open_panel(self, *, desktop=True, reduce=False, override='', rtl=False,
                   fail=None, restore=False):
        service = subprocess.Popen(
            ['node', '-e', SERVER, 'restore' if restore else 'idle'],
            cwd=Path(__file__).resolve().parents[1], stdout=subprocess.PIPE, text=True,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        self.addCleanup(service.stdout.close)
        self.addCleanup(service.wait, timeout=5)
        self.addCleanup(service.terminate)
        url = f'http://127.0.0.1:{int(service.stdout.readline())}/'
        context = self.browser.new_context(
            viewport={'width': 340 if rtl else 678, 'height': 654},
            reduced_motion='reduce' if reduce else 'no-preference',
        )
        self.addCleanup(context.close)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        self.addCleanup(self.assertEqual, errors, [])
        page.add_init_script(OBSERVE)
        if desktop:
            page.add_init_script('''window.chrome ??= {};
                window.sent = [];
                window.chrome.webview = Object.assign(new EventTarget(), {
                    postMessage(data) { if (data !== 'running-games') sent.push(data); }
                });
                window.receive = data => chrome.webview.dispatchEvent(new MessageEvent('message', {data}));''')
        if override:
            page.add_init_script(f"localStorage.setItem('mb.motionOverride', '{override}')")
        if rtl:
            page.add_init_script("localStorage.setItem('mb.langUser', 'fa')")
        if fail:
            page.route('**/' + fail, lambda route: route.abort())
        page.goto(url)
        expect(page.locator('#run')).to_be_enabled()
        return page

    def assert_no_intro(self, page):
        # Playwright's wait_for_function uses eval, which the panel CSP disallows.
        page.evaluate('() => new Promise(done => setTimeout(done, Math.max(0, 1501 - performance.now())))')
        self.assertEqual(page.evaluate('launch.count'), 0)
        expect(page.locator('#launchIntro')).to_have_count(0)

    def test_keyboard_later_and_reload(self):
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                page = self.open_panel(reduce=True, rtl=rtl)
                self.assertEqual(page.evaluate('sent'), ['ready'])
                notice = page.locator('#updates')
                expect(notice).to_be_hidden()
                page.evaluate("receive('update:offer:2.0.1:0')")
                expect(notice.get_by_role('status')).to_contain_text('2.0.1')
                expect(notice).to_contain_text('نصب' if rtl else 'install')
                update = notice.get_by_role('button', name='به‌روزرسانی' if rtl else 'Update', exact=True)
                later = notice.get_by_role('button', name='بعداً' if rtl else 'Later', exact=True)
                update.focus()
                page.keyboard.press('Tab')
                expect(later).to_be_focused()
                page.keyboard.press('Space')
                self.assertEqual(page.evaluate('sent'), ['ready', 'later'])
                page.evaluate("receive('update:hidden')")
                expect(notice).to_be_hidden()
                page.reload()
                expect(page.locator('#run')).to_be_enabled()
                self.assertEqual(page.evaluate('sent'), ['ready'])
                expect(notice).to_be_hidden()
                page.evaluate("receive('update:hidden')")
                expect(notice).to_be_hidden()
                page.close()

    def test_keyboard_consent_and_retry(self):
        for rtl in (False, True):
            with self.subTest(rtl=rtl):
                page = self.open_panel(reduce=True, rtl=rtl)
                notice = page.locator('#updates')
                update = notice.get_by_role('button', name='به‌روزرسانی' if rtl else 'Update', exact=True)
                cancel = notice.get_by_role('button', name='لغو' if rtl else 'Cancel', exact=True)
                page.evaluate("receive('update:offer:2.0.1:0')")
                update.press('Enter')
                page.evaluate("receive('update:downloading:2.0.1:42')")
                expect(notice.get_by_role('status')).to_be_focused()
                page.keyboard.press('Tab')
                expect(cancel).to_be_focused()
                expect(notice.get_by_role('progressbar')).to_have_js_property('value', 42)
                expect(notice).to_contain_text('42')
                expect(cancel).to_be_visible()
                page.evaluate("receive('update:failed:2.0.1:0')")
                expect(page.locator('#run')).to_be_enabled()
                self.assertEqual(page.evaluate('sent'), ['ready', 'update'])
                notice.get_by_role('button', name='تلاش دوباره' if rtl else 'Retry').press('Space')
                page.evaluate("receive('update:staged:2.0.1:100')")
                expect(notice).to_contain_text('بستن' if rtl else 'close')
                expect(notice).to_contain_text('تلاش' if rtl else 'try to install', timeout=1000)
                self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth'))
                cancel.press('Enter')
                self.assertEqual(page.evaluate('sent'), ['ready', 'update', 'update', 'cancel'])
                page.close()

    def test_bridge_visibility_and_service_loss(self):
        page = self.open_panel(reduce=True)
        self.assertEqual(page.evaluate('sent'), ['ready'])
        notice = page.locator('#updates')
        page.evaluate("receive('update:offer:<b>1</b>:0')")
        expect(notice).to_be_hidden()
        page.evaluate("receive('update:offer:2.0.1:0')")
        expect(notice).to_be_visible()
        page.locator('#language').click()
        expect(notice).to_contain_text('نصب')
        for state in ('starting', 'waiting', 'running', 'starting', 'unknown'):
            page.evaluate("""state => {
                stream.onmessage({data: JSON.stringify({type:'state', state, mode:'client'})});
                receive('update:offer:2.0.1:0');
            }""", state)
            expect(notice).to_be_hidden()
        page.evaluate("stream.onmessage({data: JSON.stringify({type:'state', state:'stopped'})})")
        page.evaluate("receive('update:downloading:2.0.1:42')")
        expect(notice).to_be_visible()
        page.evaluate("stream.onerror(); receive('update:offer:2.0.1:0'); stream.onopen()")
        expect(notice).to_be_hidden()
        self.assertEqual(page.evaluate('sent.at(-1)'), 'cancel')
        page.evaluate("stream.onmessage({data: JSON.stringify({type:'state', state:'stopped'})})")
        expect(notice).to_be_hidden()
        self.assertEqual(page.evaluate('sent.at(-1)'), 'ready')

    def test_minecraft_destinations(self):
        for rtl in (False, True):
            page = self.open_panel(reduce=True, rtl=rtl)
            page.click('[data-mode=client]')
            page.fill('#game', 'Minecraft')
            page.press('#game', 'Enter')
            page.evaluate("stream.onmessage({data: JSON.stringify({type:'state', state:'running', mode:'client'})})")
            addresses = page.locator('#destination input:visible')
            expect(addresses.first).to_have_value('127.0.0.1:25565')
            expect(addresses).to_have_count(2, timeout=1000)
            expect(addresses.last).to_have_value('127.0.0.1:19132')
            expect(page.locator('#destination')).to_contain_text('Bedrock')
            page.locator('#destination button:visible').last.click()
            self.assertEqual(page.evaluate('window.copied'), '127.0.0.1:19132')
            self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth'))
            page.close()

    def test_brand(self):
        page = self.open_panel()
        title = page.title()
        assert title == 'MultiBridge V2', title
        expect(page.locator('h1')).to_have_text(title)

    def test_once_then_setup_and_no_replay(self):
        page = self.open_panel()
        intro = page.locator('#launchIntro')
        expect(intro).to_be_visible(timeout=1200)
        expect(intro).to_have_text('MultiBridge V2')
        self.assertTrue(intro.locator('img').evaluate(
            "img => img.naturalWidth > 0 && img.src === document.getElementById('logo').src"))
        spins = intro.evaluate('''el => el.getAnimations({subtree:true}).filter(a =>
            a.effect.getKeyframes().some(f => /rotate.*360deg/.test(f.transform))
        ).map(a => a.effect.getTiming().iterations)''')
        self.assertEqual(spins, [1])
        expect(intro).to_have_count(0, timeout=1800)
        duration_ms = page.evaluate('launch.end - launch.start')
        assert duration_ms <= 1500, duration_ms
        self.assertLessEqual(page.evaluate('launch.end'), 1500)
        print(f'Intro duration: {duration_ms:.0f} ms')
        page.locator('[data-mode=client]').click()
        expect(page.locator('#invite')).to_be_visible()
        page.evaluate('''() => {
            stream.onerror(); stream.onopen();
            for (const state of ['starting', 'running', 'starting', 'stopped'])
              stream.onmessage({data: JSON.stringify({type:'state', state, mode:'client'})});
        }''')
        expect(page.locator('#run')).to_be_enabled()
        self.assertEqual(page.evaluate('launch.count'), 1)
        page.reload()
        expect(page.locator('#run')).to_be_enabled()
        self.assert_no_intro(page)
        page.goto(page.url)
        expect(page.locator('#run')).to_be_enabled()
        self.assert_no_intro(page)

    def test_escape_with_override_and_rtl(self):
        page = self.open_panel(reduce=True, override='reduce', rtl=True)
        expect(page.locator('html')).to_have_attribute('dir', 'rtl')
        expect(page.locator('#launchIntro')).to_be_visible(timeout=1200)
        page.keyboard.press('Escape')
        expect(page.locator('#launchIntro')).to_have_count(0, timeout=250)
        page.locator('[data-mode=client]').click()
        expect(page.locator('#invite')).to_be_visible()
        self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth'))

    def test_click_skips(self):
        page = self.open_panel()
        page.locator('#launchIntro').click(timeout=1100)
        expect(page.locator('#launchIntro')).to_have_count(0, timeout=250)
        expect(page.locator('#setup')).to_be_visible()

    def test_animation_stall_has_hard_deadline(self):
        # Isolate a stalled animation from the deliberate cold-start skip.
        page = self.open_panel(desktop=False)
        page.evaluate('''async () => {
            const { startIntro } = await import('./intro.js');
            await document.getElementById('logo').decode();
            const now = performance.now.bind(performance);
            const start = now();
            performance.now = () => now() - start;
            startIntro(true);
        }''')
        expect(page.locator('#launchIntro')).to_be_visible(timeout=1200)
        page.locator('#launchIntro').evaluate('el => el.getAnimations({subtree:true}).forEach(a => a.pause())')
        expect(page.locator('#launchIntro')).to_have_count(0, timeout=1800)
        self.assertGreaterEqual(page.evaluate('launch.end'), 1400)
        self.assertLessEqual(page.evaluate('launch.end'), 1500)

    def test_late_intro_leaves_setup_usable(self):
        page = self.open_panel(desktop=False)
        page.evaluate('''async () => {
            const { startIntro } = await import('./intro.js');
            await new Promise(done => setTimeout(done, Math.max(0, 450 - performance.now())));
            startIntro(true);
        }''')
        self.assert_no_intro(page)
        expect(page.locator('#run')).to_be_enabled()

    def test_skip_conditions_leave_setup_usable(self):
        for options in ({'reduce': True}, {'override': 'full'}, {'desktop': False},
                        {'fail': 'logo.png'}, {'fail': 'intro.js'}):
            with self.subTest(**options):
                page = self.open_panel(**options)
                self.assert_no_intro(page)
                page.locator('[data-mode=client]').click()
                expect(page.locator('#invite')).to_be_visible()
                page.close()

    def test_restored_bridge(self):
        page = self.open_panel(restore=True)
        expect(page.locator('#session')).to_be_visible()
        self.assert_no_intro(page)

    def test_failed_import_cannot_replay_on_navigation(self):
        page = self.open_panel(fail='intro.js')
        self.assert_no_intro(page)
        page.unroute('**/intro.js')
        page.goto(page.url)
        expect(page.locator('#run')).to_be_enabled()
        self.assert_no_intro(page)


if __name__ == '__main__':
    unittest.main(verbosity=2)
