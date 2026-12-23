// Sandbox entrypoint for Harborline Week Trend (predicted-stocks-week-01).
// The grader runs this offline (env_secrets: false, no network); it only
// copies the bind receipt PREDICTED.json to /output/PREDICTED.json.
// Live trading happens on the entrant's machine via node/bot.mjs.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
