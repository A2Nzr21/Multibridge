"""Connect two real panels over a private test DHT."""
import os
import subprocess
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from panel_e2e import snapshot


ROOT = Path(__file__).resolve().parents[1]
TESTNET = '''
require('hyperdht/testnet')(3).then(net => {
  console.log(net.bootstrap.map(b=>`${b.host}:${b.port}`).join(','));
  process.stdin.on('end', async()=>{ await net.destroy(); process.exit(); }).resume();
});
'''
# Inject only the private network into each real child command.
SERVICE = '''
const cp = require('child_process');
const spawn = cp.spawn;
cp.spawn = (cmd, args, opts) => spawn(cmd, [...args, '--bootstrap', process.argv[1]], opts);
require('./gui').startGui();
'''


@contextmanager
def node(script, *args):
    with subprocess.Popen(
        ['node', '-e', script, *args], cwd=ROOT, env={**os.environ, 'MB_DESKTOP': '1'},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as proc:
        try:
            line = proc.stdout.readline().strip()
            assert line, 'Test service did not start'
            yield line.split()[-1]
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.terminate()
                raise


def panel(browser, url, errors):
    page = browser.new_page(viewport={'width': 678, 'height': 654}, reduced_motion='no-preference')
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script('''Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async value => { window.copied = value; }
    }});''')
    page.goto(url)
    expect(page.locator('#run')).to_be_enabled()
    return page


def exercise(host, guest):
    host.fill('#game', 'terraria')
    host.press('#game', 'Enter')
    host.click('#network summary')
    host.click('#edit')
    host.fill('#ports', 'tcp:49175,udp:49176')
    host.click('#run')
    expect(host.locator('#sessionTitle')).to_have_text('Waiting for friends', timeout=15000)
    host.click('#copy')
    expect(host.locator('#notice')).to_have_text('Copied')
    invitation = host.evaluate('window.copied')
    snapshot(host, 'live-waiting')
    guest.click('[data-mode=client]')
    guest.fill('#invite', invitation)
    expect(guest.locator('#ports')).to_have_value('tcp:49175,udp:49176')
    guest.click('#run')
    for page in (host, guest):
        expect(page.locator('#sessionTitle')).to_have_text('Connected', timeout=45000)
        expect(page.locator('#traffic')).to_contain_text('TCP')
        expect(page.locator('#setup')).to_be_hidden()
    expect(host.locator('#clients')).to_contain_text('ms')
    expect(guest.locator('#command')).to_have_value('127.0.0.1:49175')
    snapshot(guest, 'live-connected')
    guest.click('#copyCommand')
    expect(guest.locator('#notice')).to_have_text('Copied')
    assert guest.evaluate('window.copied') == '127.0.0.1:49175'
    host.reload()
    expect(host.locator('#sessionTitle')).to_have_text('Connected')
    expect(host.locator('#clients')).to_contain_text('ms')
    expect(host.locator('#copy')).to_be_enabled()
    guest.click('#run')
    expect(host.locator('#sessionTitle')).to_have_text('Waiting for friends', timeout=20000)
    expect(host.locator('#clients')).to_be_hidden()
    expect(guest.locator('#game')).to_be_visible()
    guest.click('#run')
    # A hidden session heading can retain the previous session's text.
    for page in (guest, host):
        expect(page.locator('#status')).to_have_text('Connected', timeout=45000)
        expect(page.locator('#sessionTitle')).to_be_visible()
    host.click('#run')
    expect(guest.locator('#sessionTitle')).to_have_text('Reconnecting…', timeout=20000)
    expect(guest.locator('#destination')).to_be_hidden()
    guest.click('#run')
    for page in (host, guest):
        expect(page.locator('#status')).to_have_text('Disconnected')
        expect(page.locator('#ports')).to_have_value('tcp:49175,udp:49176')


def main():
    errors = []
    with node(TESTNET) as boot, node(SERVICE, boot) as first, node(SERVICE, boot) as second:
        with sync_playwright() as driver:
            browser = driver.chromium.launch(executable_path=os.getenv('MB_BROWSER'))
            try:
                exercise(panel(browser, first, errors), panel(browser, second, errors))
                assert not errors, errors
            finally:
                browser.close()
    print('PASS: two live panels, private DHT, invite, metrics, reload, guest exit, host loss, cancel')


if __name__ == '__main__':
    main()
