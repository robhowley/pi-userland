import process from 'node:process';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

register('./typescript-loader.mjs', import.meta.url);
const { CheckpointStore } = await import('../../extensions/remembrancer/checkpoints.ts');
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  // Tell the parent both contenders read the old version before releasing its lock.
  if (sql === 'BEGIN IMMEDIATE') process.send('waiting');
  return exec.call(this, sql);
};
const store = new CheckpointStore(process.argv[2]);
try {
  const sql = new DatabaseSync(process.argv[2]);
  try {
    sql.exec('PRAGMA busy_timeout = 5000');
    process.send({
      version: sql.prepare('PRAGMA user_version').get().user_version,
      schema: sql.prepare('PRAGMA schema_version').get().schema_version,
      sources: store.sources(),
      reviewed: store.reviewed(),
    });
  } finally {
    sql.close();
  }
} finally {
  store.close();
  process.disconnect();
}
