import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  acquireDownloadLock,
  LOCK_FILE_NAME,
  readJsonFileStrict,
  writeFileAtomic,
  writeJsonFile,
  writeJsonFileSync,
} from "../../utils/fsStore.ts";

Deno.test("fsStore - atomic file and JSON writes handle nested dirs, sync writes, and corrupt JSON detection", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeJsonFile(dir, "state.json", { step: 3 });
    const finalRes = await readJsonFileStrict<{ step: number }>(
      join(dir, "state.json"),
    );
    assertEquals(finalRes.exists, true);
    assertEquals(finalRes.data?.step, 3);

    // Atomic file write + sync write
    const txtPath = join(dir, "nested", "hello.txt");
    await writeFileAtomic(txtPath, "hello");
    assertEquals(await Deno.readTextFile(txtPath), "hello");

    writeJsonFileSync(dir, "sync.json", { ok: true });
    const syncRes = await readJsonFileStrict<{ ok: boolean }>(
      join(dir, "sync.json"),
    );
    assertEquals(syncRes.data?.ok, true);

    // Corrupt JSON detected by readJsonFileStrict
    const badPath = join(dir, "bad.json");
    await Deno.writeTextFile(badPath, "{invalid");
    const badRes = await readJsonFileStrict(badPath);
    assertEquals(badRes.exists, true);
    assertEquals(Boolean(badRes.error), true);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("fsStore - acquireDownloadLock blocks concurrent owner and reclaims stale lock", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const lock1 = await acquireDownloadLock(dir, "ebooks");
    try {
      await assertRejects(
        () => acquireDownloadLock(dir, "ebooks"),
        Error,
        "Another humble-dl instance",
      );
    } finally {
      lock1.release();
    }

    // Write a stale lockfile from 48 hours ago -> must be reclaimed cleanly
    const staleDate = new Date(Date.now() - 48 * 3600_000).toISOString();
    await Deno.writeTextFile(
      join(dir, LOCK_FILE_NAME),
      JSON.stringify({
        pid: 999999,
        token: "stale",
        command: "ebooks",
        createdAt: staleDate,
      }),
    );
    const lock2 = await acquireDownloadLock(dir, "ebooks");
    lock2.release();
    const afterRes = await readJsonFileStrict(join(dir, LOCK_FILE_NAME));
    assertEquals(afterRes.exists, false);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
