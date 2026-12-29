// Starts the packaged exe with a throwaway profile and checks it over the DevTools protocol.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const exe = process.argv[2];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-'));
const child = spawn(exe, [`--user-data-dir=${profile}`, '--remote-debugging-port=9333'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let result = 'no response';
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      const page = (await (await fetch('http://127.0.0.1:9333/json')).json()).find(t => t.type === 'page');
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      const reply = await new Promise(res => {
        ws.onmessage = e => res(JSON.parse(e.data));
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '`${location.href} models=${modelState}`', returnByValue: true } }));
      });
      ws.close();
      result = reply.result.result.value;
      if (result && !result.endsWith('loading')) break;
    } catch { /* not up yet */ }
  }
  console.log(result);
  child.kill();
  process.exit(String(result).endsWith('models=ready') ? 0 : 1);
})();
