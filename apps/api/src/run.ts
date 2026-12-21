import { start, shutdown } from './server.js';

let stopping = false;

async function handleSignal(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`[krikbuzz] ${signal} received, draining connections...`);
  try {
    await shutdown(runningApp);
    process.exit(0);
  } catch (err) {
    console.error('[krikbuzz] shutdown error:', err);
    process.exit(1);
  }
}

let runningApp: Awaited<ReturnType<typeof start>> | undefined;

start()
  .then((app) => {
    runningApp = app;
    process.on('SIGTERM', () => void handleSignal('SIGTERM'));
    process.on('SIGINT', () => void handleSignal('SIGINT'));
  })
  .catch((err) => {
    console.error('[krikbuzz] failed to start:', err);
    process.exit(1);
  });

process.on('unhandledRejection', (err) => {
  console.error('[krikbuzz] unhandled rejection:', err);
});
