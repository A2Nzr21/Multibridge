'use strict';
// Virtual LAN addresses for game engines that refuse loopback (Source/GMod).
//
// The trick is simple: a game accepts any normal private IPv4 that belongs to
// the machine, and Windows delivers locally-addressed packets to local sockets.
// So we create one isolated virtual adapter, give it 10.66.66.1/24, and bind the
// tunnel's listeners there. The game connects to 10.66.66.x and never sees
// 127.0.0.1, while the traffic still ends at a local listener.
//
// Creating the adapter and assigning addresses needs Administrator rights once.
// setup() runs an elevated PowerShell (a UAC prompt) unless the caller already
// is elevated; after that the addresses persist across reboots.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SWITCH_NAME = 'Multibridge VLAN';
const SWITCH_ALIAS = 'vEthernet (' + SWITCH_NAME + ')';
const DEFAULT_IP = '10.66.66.1';
const PREFERRED_BASES = ['10.66.66', '10.77.77', '10.99.99', '172.30.66', '192.168.213'];

// ------------------------------ address helpers ------------------------------
function parseIPv4(value) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(value == null ? '' : value).trim());
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return null;
  return { ip: octets.join('.'), octets, base: octets.slice(0, 3).join('.') };
}

function isLoopback(ip) {
  const p = parseIPv4(ip);
  return !!p && p.octets[0] === 127;
}

function isPrivate(ip) {
  const p = parseIPv4(ip);
  if (!p) return false;
  const [a, b] = p.octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Every non-internal IPv4 currently assigned to this PC, with its adapter name.
function localAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      out.push({ ip: a.address, netmask: a.netmask, internal: !!a.internal, iface: name });
    }
  }
  return out;
}

function hasAddress(ip) {
  const want = String(ip || '').trim();
  return localAddresses().some((a) => a.ip === want);
}

function baseOf(ip) {
  const p = parseIPv4(ip);
  return p ? p.base : null;
}

function assignedBase(base) {
  const b = String(base || '').trim() + '.';
  return localAddresses().filter((a) => a.ip.startsWith(b)).map((a) => a.ip);
}

// Pick a base octet triple that does not collide with an existing local subnet.
function suggestBase() {
  const taken = new Set(localAddresses().map((a) => a.ip.split('.').slice(0, 3).join('.')));
  for (const b of PREFERRED_BASES) if (!taken.has(b)) return b;
  return PREFERRED_BASES[0];
}

// The PC's real LAN IPv4 (192.168.x / 10.x / 172.16-31.x on a physical
// adapter). Games accept this address with no adapter, driver or admin rights:
// Windows delivers traffic to a local address to local sockets, and the tunnel
// listener bound there forwards it to the host's 127.0.0.1:<port>.
function lanAddress() {
  const banned = /radmin|vpn|vethernet|hyper-v|loopback|bluetooth|tap|wsl|virtual|vmware|virtualbox/i;
  const scored = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (banned.test(name)) continue;
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      const ip = a.address;
      if (a.internal || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      const rank = ip.startsWith('192.168.') ? 3
        : ip.startsWith('10.') ? 2
        : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 1 : 0;
      scored.push({ ip, iface: name, rank });
    }
  }
  scored.sort((x, y) => y.rank - x.rank);
  return scored.length ? scored[0].ip : null;
}

function normalizeIp(value) {
  const p = parseIPv4(value);
  if (!p) throw new Error('not an IPv4 address: "' + value + '"');
  if (p.octets[0] === 127) throw new Error(p.ip + ' is a loopback address; pick a private address such as ' + DEFAULT_IP);
  if (p.octets[0] === 0 || p.octets[0] === 255) throw new Error('unusable IPv4 address: ' + p.ip);
  if (p.octets[3] === 0 || p.octets[3] === 255) throw new Error('the last octet of the VLAN IP must be 1-254');
  return p;
}

// ------------------------------ elevation ------------------------------------
let elevatedCache = null;
function isElevated() {
  if (elevatedCache != null) return elevatedCache;
  if (process.platform !== 'win32') { elevatedCache = false; return false; }
  try {
    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent())' +
      '.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    elevatedCache = /true/i.test(String(r.stdout || ''));
  } catch { elevatedCache = false; }
  return elevatedCache;
}

// The elevated half. Kept ASCII-only so Windows PowerShell 5.1 parses it.
const PROVISION_PS = String.raw`param(
  [string]$Result,
  [string]$Base = '10.66.66',
  [int]$Count = 33,
  [string]$Adapter = '',
  [string]$Alias = 'vEthernet (Multibridge VLAN)',
  [switch]$Remove,
  [switch]$What
)
$ErrorActionPreference = 'Stop'
$out = New-Object System.Collections.Generic.List[string]
$code = 0
try {
  if ($Remove) {
    foreach ($a in Get-NetAdapter) {
      foreach ($ip in @(Get-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {
        if ($ip.IPAddress -like ($Base + '.*')) {
          Remove-NetIPAddress -IPAddress $ip.IPAddress -Confirm:$false -ErrorAction SilentlyContinue
        }
      }
    }
    $sw = Get-VMSwitch -Name 'Multibridge VLAN' -ErrorAction SilentlyContinue
    if ($sw) { Remove-VMSwitch -Name 'Multibridge VLAN' -Force -ErrorAction SilentlyContinue }
    $out.Add('OK removed')
  } else {
    $alias = $null
    $prefix = 24
    if ($Adapter) {
      $a = Get-NetAdapter -Name $Adapter -ErrorAction SilentlyContinue
      if (-not $a) { throw ("adapter '" + $Adapter + "' was not found") }
      $alias = $a.Name
      $prefix = 32
      $out.Add('INFO using adapter ' + $alias)
    } else {
      try {
        $sw = Get-VMSwitch -Name 'Multibridge VLAN' -ErrorAction SilentlyContinue
        if (-not $sw) {
          if ($What) { $out.Add('WHAT would create the Hyper-V switch') }
          else { New-VMSwitch -Name 'Multibridge VLAN' -SwitchType Internal | Out-Null }
        }
        for ($i = 0; $i -lt 40; $i++) {
          $a = Get-NetAdapter -Name $Alias -ErrorAction SilentlyContinue
          if ($a) { $alias = $a.Name; break }
          Start-Sleep -Milliseconds 250
        }
        if (-not $alias) { throw 'the Hyper-V VLAN adapter did not appear' }
        $out.Add('INFO using the dedicated Hyper-V adapter (' + $alias + ')')
      } catch {
        $out.Add('WARN Hyper-V VLAN unavailable: ' + $_.Exception.Message)
        $all = @(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.InterfaceDescription -notmatch 'Bluetooth' })
        $v = @($all | Where-Object { $_.InterfaceDescription -match 'Hyper-V|VPN|Virtual|TAP|Loopback' })
        $cand = if ($v.Count -gt 0) { $v[0] } else { $all[0] }
        if (-not $cand) { throw 'no usable network adapter was found' }
        $alias = $cand.Name
        $prefix = 32
        $out.Add('WARN falling back to adapter ' + $alias + ' (addresses are /32)')
      }
    }
    $added = 0
    for ($i = 1; $i -le $Count; $i++) {
      $ip = $Base + '.' + $i
      if (-not (Get-NetIPAddress -IPAddress $ip -ErrorAction SilentlyContinue)) {
        if ($What) { $out.Add('WHAT would assign ' + $ip + '/' + $prefix + ' to ' + $alias) }
        else {
          try {
            New-NetIPAddress -InterfaceAlias $alias -IPAddress $ip -PrefixLength $prefix -ErrorAction Stop | Out-Null
            $added++
          } catch { $out.Add('WARN ' + $ip + ': ' + $_.Exception.Message) }
        }
      }
    }
    $out.Add('OK alias=' + $alias + ' prefix=' + $prefix + ' added=' + $added)
  }
} catch {
  $out.Add('ERR ' + $_.Exception.Message)
  $code = 1
}
if ($Result) { $out -join "` + "`" + `n" | Set-Content -Encoding ASCII -Path $Result }
else { $out | ForEach-Object { Write-Output $_ } }
exit $code
`;

function tmpFile(ext) {
  const dir = os.tmpdir();
  const name = 'mb-vlan-' + process.pid + '-' + Math.random().toString(36).slice(2) + ext;
  return path.join(dir, name);
}

function runPowerShell(scriptFile, args, { elevate = false, timeout = 120000 } = {}) {
  const fileArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile].concat(args);
  if (!elevate || isElevated()) {
    return spawnSync('powershell.exe', fileArgs, { encoding: 'utf8', timeout, windowsHide: true });
  }
  // Re-launch the same script elevated. Start-Process -ArgumentList does not
  // quote array items, so anything with a space (e.g. "vEthernet (Multibridge
  // VLAN)") would split. Pass one base64 -EncodedCommand instead.
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const call = '& ' + q(scriptFile) + (args.length ? ' ' + args.map((a) => q(a)).join(' ') : '');
  const encoded = Buffer.from(call, 'utf16le').toString('base64');
  const cmd = '$p = Start-Process -FilePath ' + q(ps) + ' -Verb RunAs -Wait -PassThru -WindowStyle Hidden' +
    ' -ArgumentList ' + ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded].map(q).join(',') +
    '; exit $p.ExitCode';
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout, windowsHide: true });
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

// Run the provisioning script (elevating once if needed) and report its output.
function provision({ base = DEFAULT_IP.split('.').slice(0, 3).join('.'), count = 33, adapter = '', remove = false, what = false, elevate = true } = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, lines: ['ERR this feature is Windows-only'], code: -1 };
  }
  const script = tmpFile('.ps1');
  const result = tmpFile('.txt');
  try {
    fs.writeFileSync(script, PROVISION_PS, 'utf8');
    const args = ['-Result', result, '-Base', String(base), '-Count', String(count), '-Alias', SWITCH_ALIAS];
    if (adapter) args.push('-Adapter', String(adapter));
    if (remove) args.push('-Remove');
    if (what) args.push('-What');
    const r = runPowerShell(script, args, { elevate: elevate && !what });
    const lines = readLines(result);
    if (!lines.length && r && r.error) lines.push('ERR ' + r.error.message);
    if (!lines.length && r && r.stderr) {
      for (const ln of String(r.stderr).split(/\r?\n/)) if (ln.trim()) lines.push('ERR ' + ln.trim());
    }
    const ok = !!r && r.status === 0 && !lines.some((l) => l.startsWith('ERR '));
    return { ok, lines, code: r ? r.status : -1, elevated: isElevated() };
  } finally {
    try { fs.unlinkSync(script); } catch {}
    try { fs.unlinkSync(result); } catch {}
  }
}

function setup(opts = {}) {
  const base = opts.base || (opts.ip ? baseOf(opts.ip) : suggestBase());
  const res = provision({ base, count: opts.count == null ? 33 : opts.count, adapter: opts.adapter || '', elevate: opts.elevate !== false });
  const assigned = assignedBase(base);
  return { ...res, base, assigned, ok: res.ok && assigned.length > 0 };
}

function remove(opts = {}) {
  const base = opts.base || (opts.ip ? baseOf(opts.ip) : suggestBase());
  const res = provision({ base, remove: true, elevate: opts.elevate !== false });
  return { ...res, base, assigned: assignedBase(base) };
}

function status(base) {
  const b = base || suggestBase();
  const accounts = localAddresses();
  const mine = accounts.filter((a) => a.ip.startsWith(b + '.'));
  return {
    base: b,
    assigned: mine.map((a) => a.ip),
    adapters: [...new Set(mine.map((a) => a.iface))],
    local: accounts.filter((a) => !a.internal),
    suggested: suggestBase(),
  };
}

// Make sure base.1 .. base.count exist. Auto-elevates unless elevate === false.
function ensure({ base, count = 33, adapter = '', elevate = true, log = () => {} } = {}) {
  const b = base || suggestBase();
  const wanted = [];
  for (let i = 1; i <= count; i++) wanted.push(b + '.' + i);
  const have = new Set(localAddresses().map((a) => a.ip));
  const missing = wanted.filter((ip) => !have.has(ip));
  if (!missing.length) return { ok: true, already: true, base: b, assigned: wanted.filter((ip) => have.has(ip)) };

  if (!elevate) {
    return { ok: false, base: b, missing, reason: 'not-assigned' };
  }
  log('virtual LAN addresses are not assigned yet - requesting Administrator once...');
  const res = setup({ base: b, count, adapter, elevate: true });
  for (const line of res.lines) log('vlan: ' + line);
  const after = new Set(localAddresses().map((a) => a.ip));
  const still = wanted.filter((ip) => !after.has(ip));
  return { ok: still.length === 0, base: b, missing: still, already: false, lines: res.lines };
}

// A short, copy-pasteable instruction for when elevation is unavailable.
function hint(base, count = 33) {
  const b = base || suggestBase();
  return 'run once as Administrator:  ard-multibridge.exe vlan setup --ip ' + b + '.1 --addresses ' + Math.max(1, count);
}

module.exports = {
  SWITCH_NAME, SWITCH_ALIAS, DEFAULT_IP, PROVISION_PS,
  parseIPv4, isLoopback, isPrivate, normalizeIp, baseOf,
  localAddresses, hasAddress, assignedBase, suggestBase, lanAddress,
  isElevated, setup, remove, provision, status, ensure, hint,
};
