// Make one verified backup now, with the server stopped:
//
//   npm run backup
//
// While the server runs it makes its own (NYAYA_BACKUP_HOURS), and an
// administrator can ask for one under Office administration.
import "./env.js";
import * as store from "./store.js";
import { runBackup } from "./compliance.js";
import { refuseIfRunning } from "./ops.js";

await refuseIfRunning("backup");
store.load();
if (store.isEmpty()) {
  console.log("There is no data to back up yet.");
  process.exit(0);
}
try {
  const r = await runBackup("command line", { name: "Command line", role: "system" });
  store.flush();
  store.close();
  console.log(`Backed up and checked: ${r.records} records and ${r.files} files in ${r.folder}.`);
} catch (err) {
  console.error(`The backup failed: ${err.message}`);
  process.exit(1);
}
process.exit(0);
