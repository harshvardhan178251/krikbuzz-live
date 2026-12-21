import { start } from './server.js';

start().catch((err) => {
  console.error('[krikbuzz] failed to start:', err);
  process.exit(1);
});
