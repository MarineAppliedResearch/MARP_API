/**
 * Starts the file server with the computer, and again if it ever stops:
 *
 *   npm run service -- install      Windows or Linux asks the person here to allow it, once
 *   npm run service -- status
 *   npm run service -- remove       stops it. No files are touched
 *
 * Linux gets a systemd service, Windows a scheduled task. Both run as whoever installed it,
 * not as the system, and both run `keeper.js`, which starts the file server itself.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../src/config.js';

const TASK = 'MARP File Server';
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');

export function systemdUnit({ user, node, folder, script = 'src/keeper.js', about = 'MARP File Server' }) {
  const quoted = (text) => `"${text.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
  return `[Unit]
Description=${about}
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
User=${user}
WorkingDirectory=${folder.replace(/%/g, '%%')}
ExecStart=${quoted(node)} ${quoted(`${folder}/${script}`)} --log
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=90
LimitNOFILE=65536
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
`;
}

const xml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function windowsTask({ user, node, folder, script = 'src/keeper.js', about = 'Stores MARP\'s files.' }) {
  // Windows does not restart a task whose program ended. Starting it every minute, and
  // ignoring that when it is already running, does.
  const everyMinute = '<Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>';
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xml(about)} See ${xml(folder)}</Description></RegistrationInfo>
  <Triggers>
    <BootTrigger>${everyMinute}<Enabled>true</Enabled></BootTrigger>
    <RegistrationTrigger>${everyMinute}<Enabled>true</Enabled></RegistrationTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xml(node)}</Command><Arguments>&quot;${xml(folder)}\\${xml(script.replace(/\//g, '\\'))}&quot; --log</Arguments><WorkingDirectory>${xml(folder)}</WorkingDirectory></Exec></Actions>
</Task>
`;
}

const say = (program, ...args) => execFileSync(program, args, { stdio: 'inherit' });
const settings = () => { process.chdir(root); if (existsSync('.env')) process.loadEnvFile('.env'); return readConfig(); };
/** Another file server on this computer has another port, and is a service of its own. */
const named = ({ port }) => ({ task: port === 3100 ? TASK : `${TASK} ${port}`, unit: port === 3100 ? 'marp-file-server' : `marp-file-server-${port}` });

/** What Windows is told, all in one go, so that it asks only once. */
export function windowsSteps({ task, file, port, open }) {
  const quoted = (text) => `'${text.replace(/'/g, "''")}'`;
  const steps = [`schtasks.exe /Create /TN ${quoted(task)} /XML ${quoted(file)} /F`, 'if ($LASTEXITCODE) { exit $LASTEXITCODE }'];
  // Without anybody signed in, Windows cannot ask whether others may reach it, and says no.
  if (open) steps.push(`Remove-NetFirewallRule -DisplayName ${quoted(task)} -ErrorAction SilentlyContinue`, `New-NetFirewallRule -DisplayName ${quoted(task)} -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} | Out-Null`);
  return `${steps.join('; ')}; exit 0`;
}
const powershell = (script, options = {}) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'inherit', windowsHide: true, ...options });

/** Runs it as an administrator. Unless this already is one, Windows asks the person here. */
function asAdministrator(script) {
  const isOne = powershell('[bool](([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(544))', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() === 'True';
  if (isOne) { powershell(script); return; }
  console.log('Windows asks whether to allow this. Choose Yes.');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    powershell(`$ErrorActionPreference = 'Stop'; $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'; exit $p.ExitCode`, { stdio: ['ignore', 'ignore', 'ignore'] });
  } catch { throw new Error('It was not allowed, so the file server does not start with this computer yet. Run this again and choose Yes.'); }
}

/** On Linux a program is run again with sudo, which asks for the password when it needs one. */
function withSudo(args) {
  if (process.getuid() === 0) return false;
  execFileSync('sudo', [process.execPath, ...args], { stdio: 'inherit' });
  return true;
}

/**
 * Makes a program start with the computer, and again whenever it ends. MARP itself uses this too.
 *
 * @param {object} service
 * @param {string} service.task what Windows calls it.
 * @param {string} service.unit what Linux calls it.
 * @param {string} service.folder where the program is, and what it runs in.
 * @param {string} service.script the program, from there. It is given `--log`.
 * @param {number} service.port
 * @param {boolean} service.open others are to reach that port.
 * @param {string[]} service.again how to run this again, for sudo.
 */
export function installService({ task, unit, folder, script, about, port, open, again }) {
  if (process.platform === 'win32') {
    const user = `${process.env.USERDOMAIN || '.'}\\${userInfo().username}`;
    const dir = mkdtempSync(join(tmpdir(), 'marp-service-'));
    try {
      const file = join(dir, 'task.xml');
      writeFileSync(file, `\ufeff${windowsTask({ user, node: process.execPath, folder, script, about })}`, 'utf16le');
      asAdministrator(windowsSteps({ task, file, port, open }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
    return;
  }
  if (withSudo(again)) return;
  const user = process.env.SUDO_USER || userInfo().username;
  writeFileSync(`/etc/systemd/system/${unit}.service`, systemdUnit({ user, node: process.execPath, folder, script, about }));
  say('systemctl', 'daemon-reload');
  say('systemctl', 'enable', unit);
  say('systemctl', 'restart', unit);
}

/**
 * @param {string} [service.stopFile] made to ask the program to end. Without one it is cut off.
 * @param {string} service.pidFile has the `pid` of the program.
 */
export async function removeService({ task, unit, pidFile, stopFile = null, again }) {
  if (process.platform === 'win32') {
    // Taken away first, so that it is not started again. Ending the task would cut everything off.
    asAdministrator(`schtasks.exe /Delete /TN '${task}' /F; if ($LASTEXITCODE) { exit $LASTEXITCODE }; Remove-NetFirewallRule -DisplayName '${task}' -ErrorAction SilentlyContinue; exit 0`);
    if (stopFile) {
      writeFileSync(stopFile, '');
      for (let i = 0; i < 90 && existsSync(pidFile); i += 1) await sleep(1000);
      rmSync(stopFile, { force: true });
    }
    try { process.kill(JSON.parse(readFileSync(pidFile, 'utf8')).pid); } catch { /* it is not running */ }
    return;
  }
  if (withSudo(again)) return;
  say('systemctl', 'disable', '--now', unit);
  rmSync(`/etc/systemd/system/${unit}.service`, { force: true });
  say('systemctl', 'daemon-reload');
}

/** Whether it starts with this computer. */
export function isService({ task, unit }) {
  try {
    if (process.platform === 'win32') execFileSync('schtasks.exe', ['/Query', '/TN', task], { stdio: 'ignore', windowsHide: true });
    else execFileSync('systemctl', ['is-enabled', '--quiet', unit], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  try {
    if (!['install', 'remove', 'status'].includes(command)) throw new Error('Say install, status or remove.');
    if (!['win32', 'linux'].includes(process.platform)) throw new Error('This works on Windows and Linux.');
    const config = settings();               // a mistake is better said here than in a log nobody is reading
    const service = {
      ...named(config), folder: root, script: 'src/keeper.js', port: config.port, open: !['127.0.0.1', '::1', 'localhost'].includes(config.host),
      pidFile: join(config.dataDir, 'keeper.json'), stopFile: join(config.dataDir, 'stop'), again: [fileURLToPath(import.meta.url), command],
    };
    if (command === 'install') { installService(service); console.log('The file server starts with this computer now, and again whenever it stops.'); }
    if (command === 'remove') { await removeService(service); console.log('The file server no longer starts by itself. Its files are untouched.'); }
    if (command === 'status') { const yes = isService(service); console.log(yes ? 'The file server starts with this computer.' : 'The file server does not start with this computer.'); process.exitCode = yes ? 0 : 1; }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
