import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
const root = path.resolve(import.meta.dirname, '../..');
const server = spawn(process.execPath, ['--import', 'tsx', 'verification/live-attendance/preview.mts'], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Synthetic preview startup timeout')), 15000);
    const lines = createInterface({ input: server.stdout });
    lines.once('line', line => { clearTimeout(timer); lines.close(); try { resolve(JSON.parse(line).url); } catch (error) { reject(error); } });
    server.once('error', error => { clearTimeout(timer); reject(error); });
    server.once('exit', code => { clearTimeout(timer); reject(new Error(`Synthetic preview exited: ${code}`)); });
  });
  const qa = spawn(process.execPath, ['verification/live-attendance/browser-qa.mjs', url], { cwd: root, windowsHide: true, stdio: 'inherit' });
  process.exitCode = await new Promise((resolve, reject) => { qa.once('exit', code => resolve(code ?? 1)); qa.once('error', reject); });
} finally { server.kill(); }
