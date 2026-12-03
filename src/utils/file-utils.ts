import fs from "node:fs/promises";
import path from "node:path";
import { FileIoError } from "./errors.js";

/**
 * Ensures that a directory exists, creating parent directories recursively.
 */
export async function ensureDir(dirPath: string): Promise<void> {
  try {
    await fs.mkdir(dirPath, { recursive: true });
  } catch (error) {
    throw new FileIoError(`Failed to create directory: ${dirPath}`, dirPath, error);
  }
}

/**
 * Verifies that a file exists and is readable.
 */
export async function assertFileExists(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      throw new FileIoError(`Path is not a file: ${resolved}`, resolved);
    }
    return resolved;
  } catch (error) {
    if (error instanceof FileIoError) {
      throw error;
    }
    throw new FileIoError(`File does not exist or cannot be accessed: ${resolved}`, resolved, error);
  }
}

/**
 * Serializes data to pretty JSON and writes it to disk, creating parent directories if needed.
 */
export async function writeJsonFile(filePath: string, data: unknown): Promise<string> {
  const resolved = path.resolve(filePath);
  await ensureDir(path.dirname(resolved));
  try {
    const serialized = JSON.stringify(data, null, 2);
    await fs.writeFile(resolved, `${serialized}\n`, "utf8");
    return resolved;
  } catch (error) {
    throw new FileIoError(`Failed to write JSON file: ${resolved}`, resolved, error);
  }
}
