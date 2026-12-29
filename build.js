'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-desktop-'));
const output = path.resolve(process.env.MB_OUT || 'ard-multibridge.exe');
const stage = path.join(work, 'app');
try {
  fs.mkdirSync(stage);
  const files = [
    'multibridge.js',
    'gui.js',
    'vlan.js',
    'package.json',
    'package-lock.json',
    'README.md',
    'logo.png',
    'lib',
    'ui',
  ];
  for (const file of [...files, ...fs.readdirSync('.').filter((f) => /^logo-[a-z]+\.png$/.test(f))]) {
    fs.cpSync(file, path.join(stage, file), {
      recursive: true,
      filter: (src) => !src.endsWith('.test.js'),
    });
  }
  fs.copyFileSync(process.execPath, path.join(stage, 'node.exe'));
  const aliases = Object.entries(require('./desktop/process-names')).flatMap(([id, names]) =>
    names.map((name) => `${name}.exe=${id}`),
  );
  fs.writeFileSync(path.join(stage, 'game-windows.txt'), aliases.join('\n'));
  // Use the trimmed rendition created by pack.ps1 only in the staged panel.
  const page = path.join(stage, 'ui', 'index.html');
  fs.writeFileSync(page, fs.readFileSync(page, 'utf8').replace('src="logo.png"', 'src="logo-mark.png"'));
  const npm =
    process.env.npm_execpath ||
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  execFileSync(
    process.execPath,
    [npm, 'ci', '--omit=dev', '--no-fund', '--no-audit', '--prefer-offline'],
    { cwd: stage, stdio: 'inherit' },
  );
  fs.copyFileSync('desktop/WebView2.csproj', path.join(work, 'WebView2.csproj'));
  execFileSync('dotnet', ['restore', 'WebView2.csproj', '--packages', 'packages'], {
    cwd: work,
    stdio: 'inherit',
  });
  const built = path.join(work, 'MultiBridge.exe');
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'desktop/pack.ps1', stage, built],
    { stdio: 'inherit' },
  );
  fs.copyFileSync(built, output);
  process.stdout.write('Built ' + output + '\n');
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
