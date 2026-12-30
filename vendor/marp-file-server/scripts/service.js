/**
 * Starts the file server with the computer, and again if it ever stops:
 *
 *   npm run service -- install      needs an administrator (Windows) or sudo (Linux)
 *   npm run service -- status
 *   npm run service -- remove       stops it. No files are touched
 *
 * Linux gets a systemd service, Windows a scheduled task. Both run as whoever installed it,
 * not as the system, and both log to `server.log` in the data folder.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../src/config.js';

const TASK = 'MARP File Server';
const UNIT = '/etc/systemd/system/marp-file-server.service';
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');

export function systemdUnit({ user, node, folder }) {
  const quoted = (text) => `"${text.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
  return `[Unit]
Description=MARP File Server
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
User=${user}
WorkingDirectory=${folder.replace(/%/g, '%%')}
ExecStart=${quoted(node)} ${quoted(`${folder}/src/main.js`)} --log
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

export function windowsTask({ user, node, folder }) {
  // Windows does not restart a task whose program ended. Starting it every minute, and
  // ignoring that when it is already running, does.
  const everyMinute = '<Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>';
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Stores MARP's files. See ${xml(folder)}</Description></RegistrationInfo>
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
  <Actions Context="Author"><Exec><Command>${xml(node)}</Command><Arguments>&quot;${xml(folder)}\\src\\main.js&quot; --log</Arguments><WorkingDirectory>${xml(folder)}</WorkingDirectory></Exec></Actions>
</Task>
`;
}

const say = (program, ...args) => execFileSync(program, args, { stdio: 'inherit' });

function install() {
  if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
  readConfig(); // a mistake is better said here than in a log nobody is reading
  if (process.platform === 'win32') {
    const user = `${process.env.USERDOMAIN || '.'}\\${userInfo().username}`;
    const dir = mkdtempSync(join(tmpdir(), 'marp-service-'));
    try {
      const file = join(dir, 'task.xml');
      writeFileSync(file, `\ufeff${windowsTask({ user, node: process.execPath, folder: root })}`, 'utf16le');
      say('schtasks.exe', '/Create', '/TN', TASK, '/XML', file, '/F');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } else {
    const user = process.env.SUDO_USER || userInfo().username;
    writeFileSync(UNIT, systemdUnit({ user, node: process.execPath, folder: root }));
    say('systemctl', 'daemon-reload');
    say('systemctl', 'enable', 'marp-file-server');
    say('systemctl', 'restart', 'marp-file-server');
  }
  console.log('The file server starts with this computer now. Its log is server.log in the data folder.');
}

function remove() {
  if (process.platform === 'win32') {
    try { say('schtasks.exe', '/End', '/TN', TASK); } catch { /* not running */ }
    say('schtasks.exe', '/Delete', '/TN', TASK, '/F');
  } else {
    say('systemctl', 'disable', '--now', 'marp-file-server');
    rmSync(UNIT, { force: true });
    say('systemctl', 'daemon-reload');
  }
  console.log('The file server no longer starts by itself. Its files are untouched.');
}

function status() {
  if (process.platform === 'win32') say('schtasks.exe', '/Query', '/TN', TASK, '/V', '/FO', 'LIST');
  else say('systemctl', 'status', '--no-pager', 'marp-file-server');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = { install, remove, status }[process.argv[2]];
  try {
    if (!command) throw new Error('Say install, status or remove.');
    if (!['win32', 'linux'].includes(process.platform)) throw new Error('This works on Windows and Linux.');
    command();
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
