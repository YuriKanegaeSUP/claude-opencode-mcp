import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureDir,
  ensureDirSync,
  pathExists,
  readJsonFile,
  readJsonFileSync,
  writeFileAtomic,
  writeFileAtomicSync,
} from "../../src/util/fs.js";

const tempDirs: string[] = [];

async function tempDir(prefix = "co-fs-"): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })),
  );
});

describe("pathExists", () => {
  it("distinguishes existing from missing paths", async () => {
    const dir = await tempDir();
    expect(await pathExists(dir)).toBe(true);
    expect(await pathExists(path.join(dir, "missing"))).toBe(false);
  });
});

describe("ensureDir", () => {
  it("creates nested directories", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "a", "b", "c");
    await ensureDir(target);
    expect((await fs.promises.stat(target)).isDirectory()).toBe(true);
  });

  it("applies the requested mode synchronously", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "private");
    ensureDirSync(target, 0o700);
    expect((await fs.promises.stat(target)).mode & 0o777).toBe(0o700);
  });
});

describe("readJsonFile", () => {
  it("parses JSON and returns null for missing files", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "data.json");
    await fs.promises.writeFile(file, JSON.stringify({ ok: true }));
    const missing = path.join(dir, "missing.json");

    expect(await readJsonFile<{ ok: boolean }>(file)).toEqual({ ok: true });
    expect(await readJsonFile(missing)).toBeNull();
    expect(readJsonFileSync<{ ok: boolean }>(file)).toEqual({ ok: true });
    expect(readJsonFileSync(missing)).toBeNull();
  });

  it("surfaces invalid JSON instead of swallowing it", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "broken.json");
    await fs.promises.writeFile(file, "{not json");

    await expect(readJsonFile(file)).rejects.toThrow();
    expect(() => readJsonFileSync(file)).toThrow();
  });
});

describe("writeFileAtomic", () => {
  it("writes content and applies the mode", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "nested", "state.json");

    await writeFileAtomic(file, "first", { mode: 0o600 });
    expect(await fs.promises.readFile(file, "utf8")).toBe("first");
    expect((await fs.promises.stat(file)).mode & 0o777).toBe(0o600);

    writeFileAtomicSync(file, "second", { mode: 0o640 });
    expect(await fs.promises.readFile(file, "utf8")).toBe("second");
    expect((await fs.promises.stat(file)).mode & 0o777).toBe(0o640);
  });

  it("leaves no temp files behind", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "state.json");
    await writeFileAtomic(file, "x");
    writeFileAtomicSync(file, "y");
    expect(await fs.promises.readdir(dir)).toEqual(["state.json"]);
  });
});
