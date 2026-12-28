import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  acquireDownloadLock,
  LOCK_FILE_NAME,
  probeLockHeld,
  readJsonFileStrict,
  writeFileAtomic,
  writeJsonFile,
} from "../../utils/fsStore.ts";

Deno.test("fsStore - atomic file and JSON writes handle nested dirs and corrupt JSON detection", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeJsonFile(dir, "state.json", { step: 3 });
    const finalRes = await readJsonFileStrict<{ step: number }>(
      join(dir, "state.json"),
    );
    assertEquals(finalRes.exists, true);
    assertEquals(finalRes.data?.step, 3);

    // Atomic file write
    const txtPath = join(dir, "nested", "hello.txt");
    await writeFileAtomic(txtPath, "hello");
    assertEquals(await Deno.readTextFile(txtPath), "hello");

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

Deno.test("fsStore - probeLockHeld accurately detects live vs stale lockfiles", async () => {
  const dir = await Deno.makeTempDir();
  try {
    assertEquals((await probeLockHeld(dir)).exists, false);
    const lock = await acquireDownloadLock(dir, "verify");
    try {
      const active = await probeLockHeld(dir);
      assertEquals(active.exists, true);
      assertEquals(active.held, true);
      assertEquals(active.command, "verify");
    } finally {
      lock.release();
    }
    // Un-held stale lockfile with dead PID
    await Deno.writeTextFile(
      join(dir, LOCK_FILE_NAME),
      JSON.stringify({
        pid: 999_999_999,
        token: "stale",
        command: "ebooks",
        createdAt: new Date(Date.now() - 48 * 3600_000).toISOString(),
      }),
    );
    const stale = await probeLockHeld(dir);
    assertEquals(stale.exists, true);
    assertEquals(stale.held, false);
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
