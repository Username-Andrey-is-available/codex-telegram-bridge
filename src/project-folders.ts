import fs from "node:fs/promises";
import path from "node:path";

export function validProjectName(name: string): boolean {
  const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])(?:\s*\.|$)/i;
  return name.length > 0 && name.length <= 100 && !name.startsWith(".") &&
    !/[<>:"/\\|?*\x00-\x1f]/u.test(name) && !/[. ]$/u.test(name) && !reserved.test(name);
}

function within(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function resolveParent(root: string, parent: string): Promise<string> {
  const realRoot = await fs.realpath(root);
  const realParent = await fs.realpath(parent);
  if (!within(path.resolve(root), path.resolve(parent)) || !within(realRoot, realParent)) {
    throw new Error("Directory outside projects root.");
  }
  return realParent;
}

export async function listProjectFolders(root: string, parent: string): Promise<string[]> {
  const realParent = await resolveParent(root, parent);
  const entries = await fs.readdir(realParent, { withFileTypes: true });
  return entries
    .filter(entry => entry.isDirectory() && !/^[.$]/.test(entry.name) && entry.name !== "System Volume Information")
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
}

export async function createProjectFolder(root: string, parent: string, name: string): Promise<string> {
  if (!validProjectName(name)) throw new Error("Invalid project name.");
  const realParent = await resolveParent(root, parent);
  // A non-recursive mkdir fails atomically if a folder, link, or file already uses this name.
  await fs.mkdir(path.join(realParent, name));
  return path.join(path.resolve(parent), name);
}
