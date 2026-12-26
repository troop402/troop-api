import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Side-effect module imported BEFORE `server.js` in every test file (and via
 * `node --import` in npm scripts). Guarantees tests never read or mutate the
 * repository's live `./data/` directory or contact a configured GitHub data repo.
 */
if (!process.env.__TROOP_TEST_DATA_DIR) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'troop-api-test-'));
  process.env.__TROOP_TEST_DATA_DIR = tempDir;
  process.env.NODE_ENV = 'test';
  process.env.DATA_DIR = tempDir;
  process.env.GITHUB_DATA_REPO = '';
  process.env.GITHUB_DATA_TOKEN = '';
  process.env.GITHUB_DATA_BRANCH = 'main';
  process.on('exit', () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  });
}
