"""Exercise the loopback panel with a browser-local clipboard."""
import os
import subprocess
import tempfile
import time
import socket
import re
from urllib.request import urlopen
from urllib.error import URLError
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


def wait_for_motion(page, condition, timeout):
    # wait_for_function uses eval, blocked by the panel's local content policy.
    deadline = time.monotonic() + timeout / 1000
    while not page.evaluate(condition):
        if time.monotonic() >= deadline:
            raise AssertionError(f'Motion check timed out: {condition}')
        page.evaluate('() => new Promise(resolve => requestAnimationFrame(resolve))')


def snapshot(page, name):
    wait_for_motion(page, 'document.getAnimations().length === 0', timeout=3000)
    if os.getenv('MB_PREVIEW'):
        page.screenshot(path=Path(os.environ['MB_PREVIEW']) / (name + '.png'), full_page=True)


def check_views(page):
    """Replay peer events before testing actual start and stop."""
    page.add_init_script('''window.EventSource = class extends EventSource {
        constructor(...args) { super(...args); window.panelStream=this; }
    };''')
    page.emulate_media(reduced_motion='reduce')
    page.reload()
    item = page.locator
    expect(item('#run')).to_be_enabled()
    expect(item('#status')).to_have_text('Disconnected')
    expect(item('#motion')).to_have_attribute('aria-pressed', 'false')
    item('[data-mode=client]').click()
    assert page.evaluate('document.getAnimations().length === 0')
    item('[data-mode=host]').click()
    selected = item('[data-mode=host]').evaluate('e=>getComputedStyle(e).backgroundColor')
    assert selected != 'rgba(0, 0, 0, 0)', 'Selected mode needs a raised surface'
    item('#motion').click()
    page.reload()
    expect(item('#run')).to_be_enabled()
    expect(item('#motion')).to_have_attribute('aria-pressed', 'true')
    item('.mark').click()
    assert item('.mark').evaluate('el => el.getAnimations().length > 0')
    item('#run').hover(position={'x': 35, 'y': 15})
    assert item('#run').evaluate('e=>getComputedStyle(e).boxShadow!=="none" && !!e.style.getPropertyValue("--x")')
    page.mouse.down()
    wait_for_motion(page, 'new DOMMatrix(getComputedStyle(document.querySelector("#run")).transform).m42 >= 2', timeout=1500)
    page.mouse.move(1, 1)
    page.mouse.up()
    page.evaluate('window.enters = 0; document.addEventListener("animationstart",e=>{if(e.animationName==="sweep") enters++})')

    def send(**event):
        page.evaluate('e=>window.panelStream.onmessage({data:JSON.stringify(e)})', event)

    def state(value, mode='host'):
        send(type='state', state=value, mode=mode)

    state('starting')
    expect(item('#game')).to_be_hidden()
    expect(item('#runLabel')).to_have_text('Cancel')
    wait_for_motion(page, 'enters > 0', timeout=2000)
    state('waiting')
    expect(item('#sessionTitle')).to_have_text('Waiting for friends')
    expect(item('#copy')).to_have_css('flex-grow', '1')
    expect(item('#copy')).to_be_visible()
    snapshot(page, 'waiting')
    for key, name in [('abc', 'Player One'), ('def', 'Player Two')]:
        send(type='client', ev='ping', key=key, name=name, ms=28)
        state('running')
    send(type='metrics', tcp=2, udp=1, up='8KB', down='41KB', rtt=28)
    expect(item('#sessionTitle')).to_have_text('Connected')
    expect(item('#clients')).to_contain_text('Player Two')
    expect(item('#traffic')).to_contain_text('41KB')
    snapshot(page, 'friends')
    count = page.evaluate('enters')
    state('running')
    send(type='client', ev='down', key='def')
    expect(item('#clients')).not_to_contain_text('Player Two')
    snapshot(page, 'one-friend')
    assert page.evaluate('enters') == count
    send(type='client', ev='down', key='abc')
    state('waiting')
    expect(item('#traffic')).to_be_hidden()
    state('stopped')
    expect(item('#game')).to_be_visible()
    item('[data-mode=client]').click()
    item('#game').fill('terraria')
    item('#game').press('Enter')
    state('starting', 'client')
    expect(item('#copy')).to_be_hidden()
    snapshot(page, 'connecting')
    state('running', 'client')
    expect(item('#command')).to_have_value('127.0.0.1:7777')
    expect(item('#runLabel')).to_have_text('Disconnect')
    snapshot(page, 'connected')
    item('#copyCommand').click()
    expect(item('#notice')).to_have_text('Copied')
    page.evaluate('window.panelStream.onerror()')
    expect(item('#sessionTitle')).to_have_text('Status unknown')
    expect(item('#destination')).to_be_hidden()
    expect(item('#run')).to_be_disabled()
    page.evaluate('window.panelStream.onopen()')
    state('running', 'client')
    expect(item('#command')).to_be_visible()
    for width in (280, 320, 414, 840):
        page.set_viewport_size({'width': width, 'height': 700})
        for _ in range(2):
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            item('#language').click()
    state('starting', 'client')
    expect(item('#destination')).to_be_hidden()
    expect(item('#sessionTitle')).to_have_text('Reconnecting…')
    send(type='log', line='host rejected this invite')
    expect(item('#notice')).to_contain_text('secret')
    send(type='log', line='bridge stopped (exit 1)')
    state('stopped', 'client')
    expect(item('#notice')).to_contain_text('failed')
    expect(item('#session')).to_be_hidden()
    expect(item('#sessionTitle')).to_have_text('')
    expect(item('#command')).to_have_value('')
    item('[data-mode=host]').click()
    item('#motion').click()
    state('starting')
    assert page.evaluate('document.getAnimations().length===0')
    state('stopped')
    page.set_viewport_size({'width': 678, 'height': 654})
    page.emulate_media(reduced_motion='no-preference')
    page.reload()


def check_panel(page):
    check_views(page)
    item = page.locator
    expect(item('#run')).to_be_enabled()
    expect(item('#language')).to_be_visible()
    logo = item('#logo')
    logo.evaluate('el => el.decode()')
    assert logo.bounding_box()['width'] >= 64, 'Logo still too small'
    if os.getenv('MB_EXE'):
        assert logo.evaluate('el => el.naturalWidth === 192')
    page.emulate_media(reduced_motion='no-preference')
    page.evaluate('''() => {
        window.motionEvents = [];
        document.addEventListener('animationstart', e => motionEvents.push(e.animationName));
        document.addEventListener('transitionrun', e => motionEvents.push(e.propertyName));
    }''')
    item('[data-mode=client]').click()
    wait_for_motion(page, "motionEvents.includes('transform')", timeout=2000)
    item('[data-mode=host]').click()
    wait_for_motion(page, 'document.getAnimations().length === 0', timeout=2000)
    if os.getenv('MB_PREVIEW'):
        page.screenshot(path=Path(os.environ['MB_PREVIEW']) / 'host.png')
    page.emulate_media(reduced_motion='reduce')
    item('[data-mode=client]').click()
    assert page.evaluate('document.getAnimations().length === 0')
    item('[data-mode=host]').click()
    page.emulate_media(reduced_motion='no-preference')
    item('#game').fill('terrar')
    item('#game').press('Enter')
    expect(item('#game')).to_have_value('Terraria')
    item('#network summary').click()
    wait_for_motion(page, "motionEvents.includes('reveal')", timeout=2000)
    item('#edit').click()
    expect(item('#ports')).to_have_value('tcp:7777')
    item('#ports').fill('tcp:49172,udp:49173')
    item('#copy').click()
    expect(item('#notice')).to_have_text('Copied')
    wait_for_motion(page, "motionEvents.includes('confirm')", timeout=2000)
    identity = item('#bridgeId').input_value()
    secret = item('#secret').input_value()
    assert identity and secret
    item('#run').click()
    expect(item('#status')).to_have_attribute('data-state', 'waiting', timeout=15000)
    expect(item('#sessionTitle')).to_have_text('Waiting for friends')
    expect(item('#game')).to_be_hidden()
    expect(item('[data-mode=client]')).to_be_disabled()
    page.reload()
    expect(item('#status')).to_have_attribute('data-state', 'waiting')
    expect(item('#bridgeId')).to_have_value(identity)
    expect(item('#ports')).to_have_value('tcp:49172,udp:49173')
    item('#copy').click()
    expect(item('#notice')).to_have_text('Copied')
    item('#run').click()
    expect(item('#status')).to_have_attribute('data-state', 'stopped')
    item('[data-mode=client]').click()
    expect(item('#bridgeId')).to_have_value('')
    item('#paste').click()
    expect(item('#bridgeId')).to_have_value(identity)
    expect(item('#secret')).to_have_value(secret)
    expect(item('#ports')).to_have_value('tcp:49172,udp:49173')
    item('#run').click()
    expect(item('#status')).to_have_attribute('data-state', 'starting')
    expect(item('#sessionTitle')).to_have_text('Connecting…')
    expect(item('#runLabel')).to_have_text('Cancel')
    item('#run').click()
    expect(item('#status')).to_have_attribute('data-state', 'stopped')
    item('#invite').fill('Bridge ID: legacy\nSecret: example')
    expect(item('#bridgeId')).to_have_value('legacy')
    expect(item('#secret')).to_have_value('example')
    item('#game').fill('Garry')
    page.get_by_role('option').click()
    expect(item('[data-bind=vlan]')).to_have_attribute('aria-pressed', 'true')
    expect(item('#exposure')).to_have_text('Other devices on your LAN can reach these ports.')
    code = page.request.post(page.url + 'api/invite', data={
        'bridgeId': 'ports-only', 'ports': 'udp:49178'}).json()['invite']
    item('#invite').fill(code)
    expect(item('#bridgeId')).to_have_value('ports-only')
    expect(item('#game')).to_have_value('Custom ports')
    expect(item('#ports')).to_have_value('udp:49178')
    for width in (780, 414, 360, 320, 280):
        page.set_viewport_size({'width': width, 'height': 720})
        for direction in ('ltr', 'rtl'):
            expect(item('html')).to_have_attribute('dir', direction)
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            item('#language').click()
    item('#language').click()
    page.reload()
    expect(item('#run')).to_be_enabled()
    expect(item('html')).to_have_attribute('dir', 'rtl')
    expect(item('#language')).to_have_text('English')
    if os.getenv('MB_PREVIEW'):
        page.set_viewport_size({'width': 360, 'height': 780})
        snapshot(page, 'join-fa')
    expect(item('#secret')).to_have_value('')


def check_suggestions(page):
    item = page.locator
    expect(item('#run')).to_be_enabled()
    expect(item('#game')).to_have_value(re.compile('^Sunshine'))
    expect(item('[data-suggest="terraria"]')).to_be_visible(timeout=4500)
    expect(item('[data-suggest="starbound"]')).to_have_count(0)
    expect(item('[data-suggest="factorio"]')).to_have_count(0)
    # WaitForInputIdle can return before the minimized form is visible to EnumWindows.
    game = Path(os.environ['MB_LATE_FIXTURE'])
    shown = game.with_suffix('.shown')
    with subprocess.Popen([game, shown]) as fixture:
        try:
            deadline = time.monotonic() + 6
            while not shown.exists():
                if fixture.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError('Factorio test window did not appear')
                time.sleep(0.01)
            page.evaluate("window.dispatchEvent(new Event('focus'))")
            check_choices(page)
        finally:
            fixture.terminate()


def check_choices(page):
    item = page.locator
    expect(item('[data-suggest="factorio"]')).to_be_visible()
    expect(item('#game')).to_have_value(re.compile('^Sunshine'))
    if os.getenv('MB_PREVIEW'):
        page.screenshot(path=Path(os.environ['MB_PREVIEW']) / 'suggestion.png')
    item('#dismiss').click()
    expect(item('#suggestions')).to_be_hidden()
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(item('#suggestions')).to_be_hidden()
    page.reload()
    item('[data-suggest="terraria"]').click()
    expect(item('#game')).to_have_value('Terraria')
    expect(item('#portList')).to_have_text('tcp:7777')
    expect(item('#suggestions')).to_be_hidden()
    expect(item('#status')).to_have_attribute('data-state', 'stopped')
    page.reload()
    item('[data-mode=client]').click()
    expect(item('[data-suggest="factorio"]')).to_be_visible()
    code = page.request.post(page.url + 'api/invite', data={
        'bridgeId': 'test-game', 'ports': 'udp:49178'}).json()['invite']
    item('#invite').fill(code)
    expect(item('#ports')).to_have_value('udp:49178')
    expect(item('#suggestions')).to_be_hidden()
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(item('#ports')).to_have_value('udp:49178')
    expect(item('#suggestions')).to_be_hidden()


def main():
    if os.environ.get('MB_EXE'):
        return desktop(os.environ['MB_EXE'])
    with subprocess.Popen(
        ['node', 'multibridge.js', 'gui'], cwd=Path(__file__).resolve().parents[1],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        env={**os.environ, 'MB_DESKTOP': '1'},
    ) as service:
        try:
            url = service.stdout.readline().strip().split()[-1]
            assert url.startswith('http://127.0.0.1:')
            with sync_playwright() as driver:
                browser = driver.chromium.launch(executable_path=os.getenv('MB_BROWSER'))
                page = browser.new_page(viewport={'width': 780, 'height': 720})
                page.add_init_script('''let copied = '';
                    Object.defineProperty(navigator, 'clipboard', {value: {
                      writeText: async text => {copied = text}, readText: async () => copied
                    }});''')
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(url)
                check_panel(page)
                assert not errors, errors
                browser.close()
        finally:
            service.stdin.close()
    print('PASS: Host, Join, custom and legacy invites, LAN, EN/FA, responsive layout')


def desktop(exe):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    endpoint = f'http://127.0.0.1:{port}'
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
        env = {**os.environ, 'WEBVIEW2_USER_DATA_FOLDER': profile,
               'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS': f'--remote-debugging-port={port}'}
        app = subprocess.Popen([exe], env=env)
        try:
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline and app.poll() is None:
                try:
                    with urlopen(endpoint + '/json/version', timeout=1):
                        break
                except URLError:
                    time.sleep(0.15)
            else:
                raise RuntimeError('WebView2 test window not ready')
            with sync_playwright() as driver:
                browser = driver.chromium.connect_over_cdp(endpoint)
                context = browser.contexts[0]
                page = context.pages[0] if context.pages else context.wait_for_event('page')
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                expect(page).to_have_url(re.compile(r'^http://127\.0\.0\.1:\d+/$'))
                expect(page.locator('#run')).to_be_enabled()
                page.add_init_script('''let copied = '';
                    Object.defineProperty(navigator, 'clipboard', {value: {
                      writeText: async text => {copied = text}, readText: async () => copied
                    }});''')
                page.reload()
                if os.environ.get('MB_TEST_SUGGESTIONS'):
                    check_suggestions(page)
                    assert not errors, errors
                    print('PASS: visible games, refocus, multiple choices, consent, dismiss and invite priority')
                    return
                check_panel(page)
                assert not errors, errors
        finally:
            if app.poll() is None:
                app.terminate()
            app.wait(timeout=10)
    print('PASS: packaged WebView2, Host/Join, reload, invites, LAN, EN/FA, narrow layout')


if __name__ == '__main__':
    main()
