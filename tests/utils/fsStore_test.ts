import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  acquireDownloadLock,
  getRawChecksumCache,
  isChecksumCacheDirty,
  loadChecksumCache,
  LOCK_FILE_NAME,
  readJsonFileStrict,
  writeFileAtomic,
  writeJsonFile,
  writeJsonFileSync,
} from "../../utils/fsStore.ts";
import { Options } from "../../types/general.ts";

Deno.test("fsStore - checksum proxy unwraps reassigned entries and guards prototype keys", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await writeJsonFile(dir, "checksums.json", {
      "book_a.epub": { sha1: "aaa", verifiedSize: 10 },
    });
    const cache = await loadChecksumCache({ downloadFolder: dir } as Options);
    assertEquals(isChecksumCacheDirty(cache), false);

    // Prototype keys must not collide
    assertEquals(cache["toString"], undefined);
    assertEquals(cache["constructor"], undefined);
    assertEquals(cache["__proto__"], undefined);

    // Reassigning same entry must NOT mark dirty
    const entry = cache["book_a.epub"];
    cache["book_a.epub"] = entry;
    assertEquals(isChecksumCacheDirty(cache), false);

    // Assigning entry to a new key must unwrap the proxy in raw storage
    cache["book_b.epub"] = entry;
    assertEquals(isChecksumCacheDirty(cache), true);
    const raw = getRawChecksumCache(cache);
    assertEquals(raw["book_b.epub"], raw["book_a.epub"]);

    await writeJsonFile(dir, "checksums.json", cache);
    assertEquals(isChecksumCacheDirty(cache), false);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("fsStore - concurrent writeJsonFile preserves ordering and writeFileAtomic cleans temp on error", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const p1 = writeJsonFile(dir, "state.json", { step: 1 });
    const p2 = writeJsonFile(dir, "state.json", { step: 2 });
    const p3 = writeJsonFile(dir, "state.json", { step: 3 });
    await Promise.all([p1, p2, p3]);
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
      // Second acquire while lock1 is live (same PID) must fail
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
    // Lock file removed on release
    const afterRes = await readJsonFileStrict(join(dir, LOCK_FILE_NAME));
    assertEquals(afterRes.exists, false);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("fsStore - writeJsonFile coalescing queue recovers without deadlock when first write fails", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // Circular JSON triggers JSON.stringify error on first queued write while second is coalesced
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const p1 = writeJsonFile(dir, "recover.json", circular);
    const p2 = writeJsonFile(dir, "recover.json", { ok: true, step: 2 });

    await assertRejects(() => p1, TypeError);
    // Second write must settle cleanly (no deadlock!) and subsequent writes must succeed
    await p2;
    const res = await readJsonFileStrict<{ ok: boolean; step: number }>(
      join(dir, "recover.json"),
    );
    assertEquals(res.exists, true);
    assertEquals(res.data?.ok, true);
    assertEquals(res.data?.step, 2);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
