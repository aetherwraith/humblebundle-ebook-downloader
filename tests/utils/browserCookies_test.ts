import { DatabaseSync } from "node:sqlite";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  decryptChromiumCookieValue,
  parseBrowserCookieSpec,
  parseFirefoxProfilesIni,
  readChromiumCookiesFromDb,
  readCookiesFromBrowser,
  readFirefoxCookiesFromDb,
} from "../../utils/browserCookies.ts";
import { AuthError } from "../../utils/constants.ts";

async function encryptChromiumV10(
  plaintext: string,
  password = "peanuts",
  prependHostHash = false,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveKey"],
  );
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: new TextEncoder().encode("saltysalt"),
      iterations: 1,
      hash: "SHA-1",
    },
    keyMaterial,
    { name: "AES-CBC", length: 128 },
    false,
    ["encrypt"],
  );
  const iv = new Uint8Array(16).fill(0x20);
  const textBytes = new TextEncoder().encode(plaintext);
  const payload = prependHostHash
    ? new Uint8Array([...new Uint8Array(32).fill(0xab), ...textBytes])
    : textBytes;
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv }, aesKey, payload),
  );
  const out = new Uint8Array(3 + encrypted.byteLength);
  out.set(new TextEncoder().encode("v10"), 0);
  out.set(encrypted, 3);
  return out;
}

Deno.test("parseBrowserCookieSpec - parses browser, profile, paths, and rejects unsupported", () => {
  assertEquals(parseBrowserCookieSpec("firefox"), {
    browser: "firefox",
    profile: undefined,
  });
  assertEquals(parseBrowserCookieSpec("Firefox:default-release"), {
    browser: "firefox",
    profile: "default-release",
  });
  assertEquals(parseBrowserCookieSpec("chrome:Profile 1"), {
    browser: "chrome",
    profile: "Profile 1",
  });
  assertEquals(
    parseBrowserCookieSpec("firefox:C:\\Users\\me\\cookies.sqlite"),
    {
      browser: "firefox",
      profile: "C:\\Users\\me\\cookies.sqlite",
    },
  );
  assertThrows(() => parseBrowserCookieSpec("netscape"), Error, "Unsupported");
  assertThrows(() => parseBrowserCookieSpec("   "), Error, "Invalid");
});

Deno.test("parseFirefoxProfilesIni - orders install default before Profile Default=1 and others", () => {
  const ini = `
[Profile0]
Name=dev
IsRelative=1
Path=aaa.dev

[Profile1]
Name=default-release
IsRelative=1
Path=bbb.default-release
Default=1

[Profile2]
Name=work
IsRelative=0
Path=/custom/work-profile

[Install4F96D1932A9F858E]
Default=aaa.dev
Locked=1
`;
  const entries = parseFirefoxProfilesIni(ini, "/home/user/.mozilla/firefox");
  assertEquals(entries.length, 3);
  assertEquals(entries[0].name, "dev");
  assertEquals(entries[0].installDefault, true);
  assertEquals(entries[1].name, "default-release");
  assertEquals(entries[1].isDefault, true);
  assertEquals(entries[2].path, "/custom/work-profile");
});

Deno.test("readFirefoxCookiesFromDb - extracts active humblebundle.com cookies and expiry", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const dbPath = join(dir, "cookies.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE moz_cookies (
        host TEXT,
        name TEXT,
        value TEXT,
        expiry INTEGER
      );
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    const futureExp = nowSec + 86_400;
    const pastExp = nowSec - 3_600;
    const insert = db.prepare(
      "INSERT INTO moz_cookies (host, name, value, expiry) VALUES (?, ?, ?, ?)",
    );
    insert.run(".humblebundle.com", "ory_session_abc", "sess_valid", futureExp);
    insert.run(
      "www.humblebundle.com",
      "_simpleauth_sess",
      "expired_sess",
      pastExp,
    );
    insert.run(".humblebundle.com", "csrf_cookie", "csrf123", futureExp + 7200);
    insert.run(".example.com", "unrelated", "skip_me", futureExp);
    db.close();

    const res = await readFirefoxCookiesFromDb(dbPath, nowSec);
    assertEquals(res.cookieCount, 2);
    assertStringIncludes(res.cookieHeader, "ory_session_abc=sess_valid");
    assertStringIncludes(res.cookieHeader, "csrf_cookie=csrf123");
    assert(!res.cookieHeader.includes("expired_sess"));
    assert(!res.cookieHeader.includes("skip_me"));
    assertEquals(res.expiry.hasExpiredAuthCookie, true);
    assertEquals(
      res.expiry.earliestAuthExpiresAt?.getTime(),
      futureExp * 1000,
    );

    // Also verify end-to-end discovery via explicit file path
    const viaSpec = await readCookiesFromBrowser(`firefox:${dbPath}`);
    assertEquals(viaSpec.cookieCount, 2);
    assertStringIncludes(viaSpec.cookieHeader, "ory_session_abc=sess_valid");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("decryptChromiumCookieValue & readChromiumCookiesFromDb - decrypts v10 peanuts (v20 & v24) and handles v11 error", async () => {
  const encV20 = await encryptChromiumV10("tok_v20", "peanuts", false);
  assertEquals(
    await decryptChromiumCookieValue(encV20, "peanuts", 20),
    "tok_v20",
  );

  const encV24 = await encryptChromiumV10("tok_v24", "peanuts", true);
  assertEquals(
    await decryptChromiumCookieValue(encV24, "peanuts", 24),
    "tok_v24",
  );

  const v11Blob = new Uint8Array([
    ...new TextEncoder().encode("v11"),
    ...new Uint8Array(16).fill(1),
  ]);
  assertEquals(await decryptChromiumCookieValue(v11Blob), undefined);

  const dir = await Deno.makeTempDir();
  try {
    const dbPath = join(dir, "Cookies");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE meta (key TEXT NOT NULL UNIQUE PRIMARY KEY, value TEXT);
      CREATE TABLE cookies (
        host_key TEXT,
        name TEXT,
        value TEXT,
        encrypted_value BLOB,
        expires_utc INTEGER
      );
    `);
    db.prepare("INSERT INTO meta (key, value) VALUES ('version', '24')").run();
    const nowSec = Math.floor(Date.now() / 1000);
    const futureSec = nowSec + 7200;
    const chromiumExpUtc = BigInt(futureSec + 11_644_473_600) * 1_000_000n;
    const insert = db.prepare(
      "INSERT INTO cookies (host_key, name, value, encrypted_value, expires_utc) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(
      ".humblebundle.com",
      "ory_session_xyz",
      "",
      encV24,
      chromiumExpUtc,
    );
    insert.run(
      "www.humblebundle.com",
      "plain_cookie",
      "plain_val",
      new Uint8Array(0),
      chromiumExpUtc,
    );
    db.close();

    const res = await readChromiumCookiesFromDb(dbPath, nowSec);
    assertEquals(res.cookieCount, 2);
    assertStringIncludes(res.cookieHeader, "ory_session_xyz=tok_v24");
    assertStringIncludes(res.cookieHeader, "plain_cookie=plain_val");
    assertEquals(res.expiry.earliestAuthExpiresAt?.getTime(), futureSec * 1000);

    // Keyring-only v11 DB should raise an actionable AuthError
    const lockedPath = join(dir, "LockedCookies");
    const lockedDb = new DatabaseSync(lockedPath);
    lockedDb.exec(`
      CREATE TABLE cookies (
        host_key TEXT,
        name TEXT,
        value TEXT,
        encrypted_value BLOB,
        expires_utc INTEGER
      );
    `);
    lockedDb.prepare(
      "INSERT INTO cookies (host_key, name, value, encrypted_value, expires_utc) VALUES (?, ?, ?, ?, ?)",
    ).run(
      ".humblebundle.com",
      "ory_session_locked",
      "",
      v11Blob,
      chromiumExpUtc,
    );
    lockedDb.close();

    await assertRejects(
      () => readChromiumCookiesFromDb(lockedPath, nowSec),
      AuthError,
      "OS keyring",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
