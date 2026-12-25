/* Import a licensed historical ball-by-ball CSV for batter-vs-bowler stats.
   Usage: node --import tsx scripts/import-historical.mjs path/to/deliveries.csv [source] */
process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = '';
const csvPath = process.argv[2];
const source = process.argv[3] || 'licensed-historical-csv';
if (!csvPath) {
  console.error('Usage: node --import tsx scripts/import-historical.mjs <csv> [source]');
  process.exit(1);
}
const { initDb, closeSql } = await import('../apps/api/src/db.ts');
const { importHistoricalDeliveries } = await import('../apps/api/src/historical.ts');
await initDb();
const result = await importHistoricalDeliveries(csvPath, source);
console.log(JSON.stringify(result, null, 2));
await closeSql();
