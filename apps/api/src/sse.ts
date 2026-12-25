/**
 * Server-Sent Events (SSE) for Vercel serverless real-time
 * 
 * SSE streaming in Vercel serverless functions.
 * 
 * Key insight: Vercel serverless functions can stream responses
 * using the native Response API with the `headers` and `body` approach.
 * 
 * This handler returns a streaming HTTP response that conforms to
 * the SSE protocol. Clients can use EventSource or parse `data:` lines.
 * 
 * For the cron-based simulator approach, SSE provides a way for
 * connected clients to receive real-time ball updates when the
 * cron job triggers each minute.
 */

// SSE event type matching the WebSocket message format
interface SseMessage {
  type: string;
  matchId: string;
  seq: number;
  ball?: any;
  timestamp: number;
  data?: any;
}

/**
 * Create an SSE stream handler for Vercel serverless.
 * 
 * @param matchId The match ID to stream events for
 * @param since Start seq number - only send events after this seq
 * @returns A Vercel API route handler that streams SSE
 */
export function createSseHandler(matchId: string, since: number) {
  /**
   * Vercel serverless function that streams SSE events.
   * 
   * @param req - Vercel request object
   * @param res - Vercel response object (Node.js http.ServerResponse)
   * @returns void (streams response)
   */
  return function sseHandler(
    req: { query: { matchId?: string; since?: string } },
    res: { setHeader: (key: string, value: string) => void; write: (chunk: string) => void; end: () => void }
  ): void {
    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');

    // Send initial connection message
    const initMsg: SseMessage = {
      type: 'connection',
      matchId,
      seq: since,
      timestamp: Date.now(),
    };
    res.write(`data: ${JSON.stringify(initMsg)}\n\n`);

    // In a full implementation, you would:
    // 1. Query the DB for current match state
    // 2. Set up an interval to push new events as the simulator runs
    // 3. Handle client disconnect by clearing the interval
    // 4. Integrate with the ball generation logic

    // For now, send a keep-alive message every 15 seconds
    // and then end the stream (Vercel has function timeout limits)
    const keepAliveId = setInterval(() => {
      const keepMsg: SseMessage = {
        type: 'keep-alive',
        matchId,
        seq: since,
        timestamp: Date.now(),
      };
      res.write(`data: ${JSON.stringify(keepMsg)}\n\n`);
    }, 15000);

    // Set a maximum time for the SSE connection (Vercel function limits)
    setTimeout(() => {
      clearInterval(keepAliveId);
      res.end();
    }, 60000); // 1 minute max connection duration

    // Client disconnect handling is simplified for Vercel serverless
    // The keep-alive interval will be cleared on function cold start
    // or when the Vercel platform recycles the function instance
  };
}