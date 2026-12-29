"""Isolated launch checks: ephemeral loopback, headless browser, fake WebView and clipboard."""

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
                window.chrome.webview = Object.assign(new EventTarget(), {postMessage() {}});''')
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
        page.wait_for_function('performance.now() > 1500')
        self.assertEqual(page.evaluate('launch.count'), 0)
        expect(page.locator('#launchIntro')).to_have_count(0)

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
        page.wait_for_function('launch.end > launch.start', timeout=1800)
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
        page.wait_for_function('performance.now() > 1500')
        intro_count_after_reload = page.evaluate('launch.count')
        assert intro_count_after_reload == 0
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
        page = self.open_panel()
        expect(page.locator('#launchIntro')).to_be_visible(timeout=1200)
        page.evaluate('document.getAnimations().forEach(a => a.pause())')
        page.wait_for_function('launch.end > launch.start', timeout=1800)
        self.assertLessEqual(page.evaluate('launch.end'), 1500)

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
