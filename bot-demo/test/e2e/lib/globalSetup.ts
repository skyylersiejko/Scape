import type { TestProject } from 'vitest/node';
import { startServerFromEnv } from './server.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Game URL with the base path, e.g. http://127.0.0.1:5220/bot-demo/ */
    e2eBaseURL: string;
  }
}

/**
 * Start one game server for the e2e run (E2E_BASE_URL, E2E_PORT, E2E_SERVER, ...;
 * see env.ts) and stop it when the run ends. Tests read the URL with
 * `inject('e2eBaseURL')`.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const server = await startServerFromEnv();
  project.provide('e2eBaseURL', server.url);
  return async () => {
    await server.close();
  };
}
