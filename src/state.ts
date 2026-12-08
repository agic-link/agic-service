import { readFile, rename, writeFile } from "node:fs/promises";

export interface Snapshot {
  /** 上次观测到的 assets（十进制字符串） */
  assets: string;
  /** unix 秒 */
  at: number;
}

export type KeeperState = Record<string, Snapshot>;

export async function loadState(file: string): Promise<KeeperState> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as KeeperState;
  } catch {
    return {};
  }
}

export async function saveState(file: string, state: KeeperState): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, file);
}
