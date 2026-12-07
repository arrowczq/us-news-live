// 一键启动：本地服务 + 公网隧道（serveo，无需注册），自动重连并打印可分享链接
// 注意：本机沙箱禁止用管道捕获子进程输出，所以 ssh 的输出写进日志文件，再轮询日志解析地址。
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const PORT = 8899;
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const nodeExe = process.execPath;
const LOG = path.join(HERE, 'tunnel.log');
const LINK = path.join(HERE, '访问链接.txt');
const URL_RE = /https:\/\/[a-z0-9-]+\.serveousercontent\.com/i;

function lanIP() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return '127.0.0.1';
}

let currentUrl = '';
function writeLink(url) {
  currentUrl = url;
  const lan = `http://${lanIP()}:${PORT}`;
  const txt = [
    '美股一线 · 访问地址',
    '',
    `公网（手机/微信，任意网络）：${url}`,
    `局域网（同一 WiFi，更快更稳）：${lan}`,
    '',
    `生成时间：${new Date().toLocaleString('zh-CN')}`,
    '公网地址随隧道重启会变化（本程序会自动重连并更新本文件）；局域网地址固定不变。',
  ].join('\r\n');
  try { fs.writeFileSync(LINK, txt, 'utf8'); } catch {}
  console.log('\n====== 分享链接 ======');
  console.log('公网 :', url);
  console.log('局域网:', lan);
  console.log('（已写入 访问链接.txt）\n');
}

// 1) 本地服务（stdio 继承，可见日志）
const server = spawn(nodeExe, [path.join(HERE, 'app.mjs')], { cwd: HERE, stdio: 'inherit' });

// 2) 隧道：输出重定向到日志文件，轮询解析
function tunnel() {
  try { fs.writeFileSync(LOG, ''); } catch {}
  const out = fs.openSync(LOG, 'a');
  const args = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
    '-o', 'ServerAliveInterval=20', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=15',
    '-R', `80:127.0.0.1:${PORT}`, 'serveo.net'];
  const ssh = spawn('ssh', args, { stdio: ['ignore', out, out] });
  console.log('[tunnel] 连接中…');
  const poll = setInterval(() => {
    try {
      const t = fs.readFileSync(LOG, 'utf8');
      const m = t.match(URL_RE);
      if (m && m[0] !== currentUrl) { clearInterval(poll); writeLink(m[0]); }
    } catch {}
  }, 1000);
  const hardStop = setTimeout(() => {
    // 60 秒还没拿到地址，说明隧道建立失败，重启
    if (!currentUrl) { try { ssh.kill(); } catch {} }
  }, 60000);
  ssh.on('exit', (code) => {
    clearInterval(poll); clearTimeout(hardStop);
    try { fs.closeSync(out); } catch {}
    console.log(`[tunnel] 断开(code=${code})，5 秒后重连…`);
    setTimeout(tunnel, 5000);
  });
  return ssh;
}

setTimeout(tunnel, 1500);

server.on('exit', (code) => {
  console.log(`[server] 退出(code=${code})，按 Ctrl+C 结束`);
  process.exit(code || 0);
});

process.on('SIGINT', () => { try { server.kill(); } catch {} process.exit(0); });
