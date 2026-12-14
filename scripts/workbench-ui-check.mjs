import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { panelHtml } from '../src/panel.mjs';
import { Workbench } from '../src/workbench.mjs';
import { OrderBook } from '../src/orders.mjs';
import { settingsSnapshot } from '../src/settings-snapshot.mjs';
import { runSddAction } from '../src/sdd-workspace.mjs';
import { saveDelegation } from '../src/delegation.mjs';

await mkdir(fileURLToPath(new URL('../.local/', import.meta.url)), { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'cta-ui-browser-'));
const home = join(root, 'dev-home');const project = join(root, 'project');
await mkdir(home, { recursive: true });await mkdir(project, { recursive: true });
const book = new OrderBook(home);await book.open();
await book.runtime({ active: true, protocol: 2, at: new Date().toISOString(), catalog: {
  models: [{ provider: 'qoder', model: 'Synthetic-Default', name: 'Synthetic Default', efforts: ['low'], default_effort: null }],
  permission_control: { available: true, presets: [] },
} }, 'qoder');
await writeFile(join(home, 'delegation.json'), JSON.stringify({ enabled: false, executor: 'qoder', route: { provider: 'qoder', model: 'Synthetic-Default' } }));
const work = new Workbench(home);
const submitted = await work.submit({
  goal: '合成 UI 验收：检查来源、实际模型、事件时间线与人工核对。',
  directory: project, chat_id: 'chat-synthetic', turn_id: 'turn-synthetic', title: '合成 UI 任务',
});
await book.transition(submitted.order_id, 'completed', {
  conversation_id: 'native-synthetic', route: { provider: 'qoder', model: 'Synthetic-Default' }, native_model: 'Synthetic-Actual',
  output: { text: '执行端自报完成（仅合成数据）。' },
  events: [
    { event_id: 'tool-read', type: 'tool', tool: 'Read', text: '读取合成文件', summary: 'C:\\synthetic\\README.md' },
    { event_id: 'tool-result', type: 'result', tool: 'Read', text: '合成工具结果', summary: 'token=[已隐藏]' },
    { event_id: 'text-result', type: 'text', text: '执行端自报完成（仅合成数据）。' },
  ],
});

const parentHtml = `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0}</style></head><body><iframe src="/panel"></iframe><script>
const frame=document.querySelector('iframe');
const send=(id,result)=>frame.contentWindow.postMessage({jsonrpc:'2.0',id,result},'*');
window.addEventListener('message',async event=>{
  const message=event.data;if(!message||message.jsonrpc!=='2.0')return;
  if(message.method==='ui/initialize'){
    send(message.id,{protocolVersion:'2026-01-26',hostContext:{theme:'light',threadId:'chat-synthetic',turnId:'turn-synthetic'}});return;
  }
  if(message.method==='tools/call'){
    try{
      const response=await fetch('/api/tool',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(message.params)});
      const value=await response.json();send(message.id,value);
    }catch(error){frame.contentWindow.postMessage({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:error.message}},'*');}
  }
});
</script></body></html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') { res.writeHead(204).end();return; }
  if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(parentHtml);return; }
  if (req.method === 'GET' && url.pathname === '/panel') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await panelHtml({ development: true }));return; }
  if (req.method === 'POST' && url.pathname === '/api/tool') {
    let body = '';for await (const chunk of req) { body += chunk;if (body.length > 100000) throw new Error('preview input too large'); }
    const { name, arguments: input } = JSON.parse(body);
    if (['panel_snapshot', 'panel_settings'].includes(name)) {
      const { snapshot } = await book.runtime(null, 'qoder');
      await book.runtime({ ...snapshot, at: new Date().toISOString() }, 'qoder');
    }
    let result;
    if (name === 'panel_workbench') {
      if (input.action === 'list') result = await work.list(input);
      else if (input.action === 'detail') result = await work.detail(input);
      else if (input.action === 'submit') result = await work.submit(input);
      else if (input.action === 'append' || input.action === 'cancel') result = await work.update(input.action, input);
      else result = await work.verify(input);
    } else if (name === 'panel_snapshot') result = { ...await settingsSnapshot(home, { development: true }), activation: { status: 'untrusted', scope: 'global' } };
    else if (name === 'panel_sdd') result = await runSddAction(home, input);
    else if (name === 'panel_update') result = { status: 'blocked', auto_update: false, message: '开发版更新禁用。' };
    else if (name === 'panel_settings') result = await saveDelegation(home, input);
    else throw new Error(`unexpected preview tool ${name}`);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ structuredContent: result }));return;
  }
  res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;const appUrl = `http://127.0.0.1:${port}/`;

if (process.argv.includes('--serve-only')) {
  console.log(JSON.stringify({ url: appUrl, synthetic: true }));
  await new Promise(resolve => process.once('SIGINT', resolve));
  await work.close();await new Promise(resolve => server.close(resolve));
  process.exit(0);
}

const probe = createServer();await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const debugPort = probe.address().port;await new Promise(resolve => probe.close(resolve));
const chromeExecutable = process.env.CHROME_PATH ?? (existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const chrome = spawn(chromeExecutable, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  `--user-data-dir=${join(root, 'chrome-profile')}`, `--remote-debugging-port=${debugPort}`, '--window-size=1440,1100', appUrl,
], { stdio: 'ignore' });
let chromeClosed = false;chrome.once('close', () => { chromeClosed = true; });

let ws;let nextId = 0;const pending = new Map();const exceptions = [];
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;pending.set(id, { resolve, reject });ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression => {
  const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
  return response.result?.value;
};
const frameEvaluate = expression => evaluate(`((document,window)=>(${expression}))(document.querySelector('iframe').contentDocument,document.querySelector('iframe').contentWindow)`);
const waitFor = async (expression, label) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await frameEvaluate(`Boolean(${expression})`)) return;
    await delay(50);
  }
  throw new Error(`UI wait timed out: ${label}`);
};

try {
  let target;
  for (let attempt = 0; attempt < 100 && !target; attempt++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      target = pages.find(page => page.type === 'page' && page.url.startsWith(appUrl));
    } catch {}
    if (!target) await delay(50);
  }
  if (!target) throw new Error('Chrome DevTools target unavailable');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true });ws.addEventListener('error', reject, { once: true }); });
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));else waiter.resolve(message.result);
    }
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails);
  });
  await call('Page.enable');await call('Runtime.enable');
  await waitFor(`document.querySelector('#workbench') && !document.querySelector('#workbench').hidden && document.querySelector('.wb-task')`, 'workbench task list');
  const title = await frameEvaluate(`document.querySelector('#app-title').textContent`);
  if (!title.includes('开发版')) throw new Error(`unexpected title ${title}`);
  const source = await frameEvaluate(`document.querySelector('#wb-chat-id').value`);
  if (source !== 'chat-synthetic') throw new Error(`unexpected source ${source}`);
  await frameEvaluate(`document.querySelector('.wb-task').click()`);
  await waitFor(`document.querySelector('#wb-detail-facts').textContent.includes('Synthetic-Actual')`, 'reported model');
  const facts = await frameEvaluate(`document.querySelector('#wb-detail-facts').textContent`);
  if (!facts.includes('Synthetic-Default') || !facts.includes('Synthetic-Actual')) throw new Error('requested/reported model missing');
  await waitFor(`document.querySelectorAll('#wb-events .wb-event').length >= 3`, 'event timeline');
  await writeFile(new URL('../.local/workbench-ui-preview.png', import.meta.url), Buffer.from((await call('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await frameEvaluate(`document.querySelector('#wb-verify').click()`);
  await waitFor(`document.querySelector('#wb-verification').textContent.includes('已人工核对')`, 'manual verification');
  await frameEvaluate(`(document.querySelector('#wb-append-message').value='合成补充',document.querySelector('#wb-append').click())`);
  await waitFor(`document.querySelector('#wb-action-message').textContent.includes('补充工作单已保存')`, 'append receipt');
  await waitFor(`document.querySelector('#wb-verification').textContent.includes('未核对')`, 'review reset after append');
  await frameEvaluate(`(window.confirm=()=>true,document.querySelector('#wb-cancel').click())`);
  await waitFor(`document.querySelector('#wb-cancel').textContent.includes('停止请求中')`, 'cancellation requested state');

  await frameEvaluate(`(document.querySelector('#wb-goal').value='第二个合成任务',document.querySelector('#wb-directory').value=${JSON.stringify(project)},document.querySelector('#wb-submit-button').click())`);
  await waitFor(`document.querySelector('#wb-submit-message').textContent.includes('任务工作单已保存')`, 'manual submit receipt');
  const list = await work.list({ filter: 'chat', chat_id: 'chat-synthetic' });
  if (list.total !== 2) throw new Error(`expected two synthetic orders, got ${list.total}`);
  if (exceptions.length) throw new Error(`browser exceptions: ${JSON.stringify(exceptions)}`);
  console.log(JSON.stringify({ result: 'passed', title, source, tasks: list.total,
    checked: ['task detail', 'requested/reported model', 'event timeline', 'manual verification', 'append receipt', 'review reset', 'cancellation request', 'manual submit'],
    cancellation: 'request only; no executor configured and no success claimed', screenshot: new URL('../.local/workbench-ui-preview.png', import.meta.url).pathname }));
  await call('Browser.close');
} catch (error) {
  if (ws) {
    try {
      console.error('UI_DEBUG', JSON.stringify({
        text: await evaluate(`document.querySelector('iframe')?.contentDocument?.body?.innerText?.slice(0,4000)`),
        sourceHelp: await evaluate(`document.querySelector('iframe')?.contentDocument?.querySelector('#wb-source-help')?.textContent`),
        host: await evaluate(`typeof document.querySelector('iframe')?.contentWindow?.agentsHost`), exceptions,
      }));
      await writeFile(new URL('../.local/workbench-ui-failure.png', import.meta.url), Buffer.from((await call('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    } catch (diagnosticError) { console.error('UI_DEBUG_FAILED', diagnosticError.message); }
  }
  throw error;
} finally {
  if (ws) ws.close();
  if (!chromeClosed) {
    await Promise.race([once(chrome, 'close'), delay(3000)]);
    if (!chromeClosed) chrome.kill();
    await Promise.race([once(chrome, 'close'), delay(3000)]);
  }
  await new Promise(resolve => server.close(resolve));await work.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
