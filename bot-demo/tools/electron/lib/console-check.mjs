// C5: nothing on the console, no blocked content, no dead process, in every visit to the app.
import { formatEntry, isProblem, ruleMatches } from './suite.mjs';

/** Console output that comes from the check itself, not from Scape. */
const EXPECTED = [
  {
    id: 'google-fonts',
    why: 'the check lets nothing out to the internet, and style.css asks fonts.googleapis.com for two typefaces',
    text: /ERR_BLOCKED_BY_CLIENT|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_|ERR_SSL_|ERR_FAILED|ERR_ABORTED/,
    url: /^https:\/\/fonts\.googleapis\.com\//,
  },
  {
    id: 'electron-dev-csp',
    why: 'Electron prints this when it runs as its own development binary; the packaged app (C13) does not',
    kind: 'console',
    type: 'warning',
    text: /Electron Security Warning \(Insecure Content-Security-Policy\)/,
  },
];

/** Adds what one visit printed. `extra`: rules for what a visit provokes on purpose. Call it before closing the app. */
export async function watchConsole(check, desktop, extra = []) {
  await desktop.look();
  const rules = [...EXPECTED, ...extra];
  const problems = desktop.console.entries.filter(isProblem);
  const explained = new Set(check.facts.explained ?? []);
  for (const entry of problems) {
    const rule = rules.find((r) => ruleMatches(r, entry));
    if (rule) explained.add(`${rule.id}: ${rule.why}`);
    else check.problem(formatEntry(entry).slice(0, 600));
  }
  check.fact('explained', [...explained].sort());
  check.fact('cspEvents', (check.facts.cspEvents ?? 0) + desktop.csp.length);
  check.measure('visits', [...(check.measured.visits ?? []), `${desktop.label}: ${desktop.console.entries.length} lines`]);
  for (const event of desktop.csp) check.problem(`${desktop.label}: content blocked by a security policy: ${event}`);
  for (const gone of desktop.seen.gone) check.problem(`${desktop.label}: a process died: ${JSON.stringify(gone)}`);
}
