// Runs an expression in the app's page, through its debugging port, and prints what comes out of it as JSON.
//   node evaluate.mjs <port> <expression>
const [, , port, expression] = process.argv;
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find(({ type, url }) => type === 'page' && url.startsWith('app://scape/'));
if (!page) throw new Error('the app has no page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('the page can not be reached')); });
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
const { result, error } = await new Promise((ok) => { ws.onmessage = (event) => ok(JSON.parse(event.data)); });
ws.close();
if (error || result.exceptionDetails) throw new Error(error?.message ?? result.exceptionDetails.exception?.description ?? 'the expression failed');
console.log(JSON.stringify(result.result.value ?? null));
