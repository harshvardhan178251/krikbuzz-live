import test from 'node:test';
import assert from 'node:assert/strict';

const { bucketForRuns, scorePrediction, formatOvers, runRate, computeScorecard } =
  await import('../src/scorecard.ts');
const { guardAnswer, REFUSAL, MockProvider } = await import('../src/ai.ts');
const { rateLimiter } = await import('../src/ratelimit.ts');

test('buckets map every run total to the right bucket', () => {
  assert.equal(bucketForRuns(0), '0-5');
  assert.equal(bucketForRuns(5), '0-5');
  assert.equal(bucketForRuns(6), '6-10');
  assert.equal(bucketForRuns(10), '6-10');
  assert.equal(bucketForRuns(11), '11+');
  assert.equal(bucketForRuns(36), '11+');
});

test('prediction scoring is 10 exact, 3 adjacent, 0 otherwise', () => {
  assert.equal(scorePrediction(7, '6-10'), 10);
  assert.equal(scorePrediction(4, '6-10'), 3);
  assert.equal(scorePrediction(12, '6-10'), 3);
  assert.equal(scorePrediction(2, '11+'), 0);
  assert.equal(scorePrediction(15, '0-5'), 0);
});

test('overs and run rate use legal balls only', () => {
  assert.equal(formatOvers(0), '0.0');
  assert.equal(formatOvers(7), '1.1');
  assert.equal(runRate(30, 12), '15.00');
  assert.equal(runRate(0, 0), '0.00');
  const card = computeScorecard([
    { runs: 1, isLegal: true, isWicket: false },
    { runs: 1, isLegal: false, isWicket: false }, // wide: run counts, ball does not
    { runs: 4, isLegal: true, isWicket: true },
    { runs: 6, isLegal: true, isWicket: false },
  ], 1, 4);
  assert.equal(card.runs, 12);
  assert.equal(card.legalBalls, 3);
  assert.equal(card.overs, '0.3');
  assert.equal(card.wickets, 1);
  assert.equal(card.runRate, '24.00');
});

test('AI guardrail rejects numbers that are not in the facts', () => {
  const facts = { score: { runs: 42, wickets: 3, overs: '6.2', runRate: '6.72' } };
  assert.equal(guardAnswer('The score is 42 for 3.', facts), 'The score is 42 for 3.');
  assert.equal(guardAnswer('The score is 99 for 3.', facts), REFUSAL);
  assert.equal(guardAnswer('They scored 400 runs.', facts), REFUSAL);
  assert.equal(guardAnswer('', facts), REFUSAL);
});

test('mock moderation blocks abuse and allows normal fan chat', async () => {
  const ai = new MockProvider();
  assert.equal((await ai.moderate('You idiot')).allowed, false);
  assert.equal((await ai.moderate('I will kill you')).allowed, false);
  assert.equal((await ai.moderate('What a superb cover drive by Kohli!')).allowed, true);
  assert.equal((await ai.moderate('India will win this match')).allowed, true);
});

test('mock commentary is generated only from ball data', async () => {
  const ai = new MockProvider();
  const ball = {
    type: 'ball', seq: 1, id: 'x', matchId: 'demo', innings: 1, over: 1, ballInOver: 1,
    batter: 'Virat Kohli', bowler: 'Pat Cummins', runs: 4, batterRuns: 4, extraRuns: 0,
    extraType: null, isLegal: true, isWicket: false, wicketType: null, commentary: null,
    createdAt: 1, scoreboard: { runs: 4, wickets: 0, legalBalls: 1, overs: '0.1', runRate: '24.00', innings: 1, lastSeq: 1 },
  };
  const line = await ai.commentary(ball);
  assert.match(line, /FOUR/);
  assert.match(line, /Virat Kohli/);
  assert.ok(!/\d/.test(line.replace('4', '')), 'no invented numbers beyond the ball data');
});

test('chat rate limiter allows 5 in 10 seconds and blocks the 6th', async () => {
  await rateLimiter.init();
  const key = `unit-${Date.now()}`;
  for (let i = 0; i < 5; i++) {
    assert.equal((await rateLimiter.check(key, 5, 10_000)).allowed, true);
  }
  assert.equal((await rateLimiter.check(key, 5, 10_000)).allowed, false);
});
