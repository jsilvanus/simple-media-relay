// Startup check that a folder exists (created when missing) and accepts writes.
import fs from 'node:fs';
import path from 'node:path';

/** { ok: true, dir } when dir is (or can be made) a writable folder, else { ok: false, dir, error }. */
export function ensureWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-check-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return { ok: true, dir };
  } catch (err) {
    return { ok: false, dir, error: err.message };
  }
}
