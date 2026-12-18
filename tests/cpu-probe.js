// Loaded into a wl that helpers.js cpuMs times (--import): at its exit it writes the processor time it used.
import fs from 'node:fs';
process.on('exit', () => {
  const { user, system } = process.cpuUsage();
  fs.writeFileSync(process.env.WL_TEST_CPU_FILE, String((user + system) / 1000));
});
