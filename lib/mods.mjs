import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function loadMod(nameOrPath, { adaptersDir = resolve("adapters") } = {}) {
  const explicit = isAbsolute(nameOrPath) || nameOrPath.includes("/") || nameOrPath.includes("\\") || nameOrPath.endsWith(".mjs") || nameOrPath.startsWith(".");
  const candidates = explicit ? [resolve(nameOrPath), resolve(nameOrPath, "index.mjs")] : [resolve(adaptersDir, `${nameOrPath}.mjs`), resolve(adaptersDir, nameOrPath, "index.mjs")];
  let loaded, loadedPath, lastError;
  for (const candidate of candidates) {
    try { loaded = await import(pathToFileURL(candidate)); loadedPath = candidate; break; }
    catch (error) { if (!["ERR_MODULE_NOT_FOUND", "ERR_UNSUPPORTED_DIR_IMPORT", "EISDIR"].includes(error.code)) throw error; lastError = error; }
  }
  if (!loaded) throw new Error(`Mod not found: ${nameOrPath}${lastError ? ` (${lastError.message})` : ""}`);
  validateManifest(loaded.manifest, loadedPath);
  if (typeof loaded.default !== "function") throw new Error(`Invalid mod ${loadedPath}: default export must be a create(ctx) function`);
  return { manifest: loaded.manifest, create: loaded.default, path: loadedPath };
}

function validateManifest(manifest, file) {
  if (!manifest || typeof manifest !== "object") throw new Error(`Invalid mod ${file}: missing manifest export`);
  for (const field of ["name", "version", "provider"]) if (typeof manifest[field] !== "string" || !manifest[field]) throw new Error(`Invalid mod ${file}: manifest.${field} must be a non-empty string`);
  if (manifest.needs !== undefined && (!Array.isArray(manifest.needs) || manifest.needs.some(item => typeof item !== "string" || !item))) throw new Error(`Invalid mod ${file}: manifest.needs must be an array of executable names`);
}

export async function checkNeeds(manifest) {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  const missing = [];
  for (const executable of manifest.needs || []) {
    let found = false;
    for (const dir of dirs) for (const extension of extensions) {
      const candidate = resolve(dir, process.platform === "win32" && executable.toLowerCase().endsWith(extension.toLowerCase()) ? executable : executable + extension);
      try { await access(candidate, constants.X_OK); found = true; break; } catch {}
    }
    if (!found) missing.push(executable);
  }
  return missing;
}
