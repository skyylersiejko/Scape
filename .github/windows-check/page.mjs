// What the app's page shows, through its debugging port: its address, title and first words.
//   node page.mjs <port>
const port = process.argv[2];
try {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  for (const t of targets) console.log(`target: ${t.type} ${t.url} "${t.title}"`);
  const page = targets.find(t => t.type === 'page');
  if (!page) throw new Error('no page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  const expression = `JSON.stringify({ href: location.href, ready: document.readyState, text: document.body ? document.body.innerText.slice(0, 600) : null })`;
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  const reply = await new Promise(ok => { ws.onmessage = e => ok(JSON.parse(e.data)); });
  console.log(`page: ${reply.result?.result?.value ?? JSON.stringify(reply)}`);
  ws.close();
} catch (e) {
  console.log(`no page: ${e.message}`);
}
process.exit(0);
