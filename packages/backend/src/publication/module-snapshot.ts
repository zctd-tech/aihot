import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.ts";

// Only a reader may share a view. Workers that edit a snapshot before publishing still use read().
function freezeJson<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

// Workers and API share the data directory. Only publish complete JSON snapshots.
export function moduleSnapshot<T>(name: string, parse: (raw: unknown) => T) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("Invalid snapshot name");
  const dir = path.join(config.dataDir, "publication");
  const file = path.join(dir, name + ".json");
  let latest: { version: string; view: Promise<T | null> } | undefined;
  async function read(): Promise<T | null> {
    try {
      return parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  return {
    read,
    async view(): Promise<T | null> {
      // publish() replaces the inode, including when a different process writes an equal-sized file.
      let version: string;
      try {
        const s = await stat(file, { bigint: true });
        version = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          latest = undefined;
          return null;
        }
        throw error;
      }
      if (latest?.version === version) return latest.view;
      const view = read().then(freezeJson).catch(error => {
        if (latest?.view === view) latest = undefined;
        throw error;
      });
      latest = { version, view };
      return view;
    },
    async publish(value: T) {
      const json = JSON.stringify(parse(value));
      await mkdir(dir, { recursive: true });
      const tmp = file + "." + crypto.randomUUID();
      await writeFile(tmp, json);
      await rename(tmp, file);
    },
  };
}
