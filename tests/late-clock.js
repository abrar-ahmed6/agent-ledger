// Loaded into a wl by --import: while it has the file WL_TEST_LATE_FILE open, its clock is
// WL_TEST_LATE_MS ahead. A test of a hook that has little time left for that file plants it this
// way, so the rest of the hook (git above all) keeps its whole budget on a busy Mac too.
import fs from 'node:fs';
const { WL_TEST_LATE_FILE: late, WL_TEST_LATE_MS: ms } = process.env;
const { openSync, closeSync } = fs;
const now = Date.now;
const open = new Set();
fs.openSync = (file, ...rest) => {
  const fd = openSync(file, ...rest);
  if (file === late) open.add(fd);
  return fd;
};
fs.closeSync = (fd) => { open.delete(fd); closeSync(fd); };
Date.now = () => now() + (open.size ? Number(ms) : 0);
