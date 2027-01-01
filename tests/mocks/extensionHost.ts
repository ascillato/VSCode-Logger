import { vi } from 'vitest';

vi.mock('vscode', () => import('./vscode'));

// The mock extension path has no bundled SSH provider. sshTransport.test.ts loads the real one.
vi.mock(import('../../src/sshAlgorithms.mjs'), async (importOriginal) => ({
  ...(await importOriginal()),
  initializeSntrup761: async () => undefined,
}));
