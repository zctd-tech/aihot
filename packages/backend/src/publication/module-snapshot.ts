import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.ts";

// Workers and API share the data directory. Only publish complete JSON snapshots.
export function moduleSnapshot<T>(name: string, parse: (raw: unknown) => T) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("Invalid snapshot name");
  const dir = path.join(config.dataDir, "publication");
  const file = path.join(dir, name + ".json");
  return {
    async read(): Promise<T | null> {
      try {
        return parse(JSON.parse(await readFile(file, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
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
