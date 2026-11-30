#!/usr/bin/env node
// canon-sync.mjs — типовой синк копий канона в репозиторий проекта.
// Мастер скрипта — SeregaCh/canon, tools/canon-sync.mjs (переносит Ревизор, тело байт в байт);
// образец в репозитории Пульта — docs/canon-tools/canon-sync.mjs.
//
// Использование (из корня репозитория проекта; общий клон canon держит Пульт, проект читает его без ключей):
//   node /srv/canon/tools/canon-sync.mjs --canon /srv/canon --repo . --expect <хеш> [--files METHOD.md,GRANDROADMAP.md] [--dry-run]
//
// Гарантии: только Node без зависимостей; клон canon — ТОЛЬКО ЧТЕНИЕ (каждый git в нём идёт с
// `-c safe.directory=<клон>`, `-c core.fsmonitor=`, `-c core.hooksPath=/dev/null` и `--no-optional-locks`; клон принадлежит другому пользователю); все файлы
// проверяются ДО первой записи; ошибка любого файла — код выхода 1, ни одного изменённого файла, ни коммита;
// `--expect <хеш>`: HEAD клона не равен закреплённому хешу — стоп без записи («canon ушёл вперёд»);
// `--dry-run`: полный план и вывод без записи и коммита; повтор на том же хеше — «изменений 0»;
// один коммит только синканных файлов; `git push` скрипт не делает.

import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const CANON_FILES = ["METHOD.md", "CONVENTIONS.md", "БИБЛИОТЕКА.md", "GRANDROADMAP.md", "GRANDROADMAPMOBILE.md", "ПУЛЬТ.md"];
// Обязательные файлы канона (решение Ревизора 2026-11-30): нет в проекте, но есть в canon — создаются с синк-шапкой. Остальные отсутствующие не создаются.
const REQUIRED_CANON_FILES = ["ПУЛЬТ.md"];
const HEADER_PREFIX = "> **СИНХРО-КОПИЯ.**";

// Закрытый перечень восьми запрещённых невидимых символов (как src/canonInvisibleChars.ts в Пульте); только escape-последовательности.
const FORBIDDEN = {
  "U+00A0": "\u00A0",
  "U+0301": "\u0301",
  "U+200B": "\u200B",
  "U+00AD": "\u00AD",
  "U+202F": "\u202F",
  "U+2011": "\u2011",
  "U+FEFF": "\uFEFF",
  "U+2060": "\u2060",
};

// Формулировка синк-шапки — одна константа (ответ Ревизора 2026-11-30).
function buildHeader(date, hash7, version) {
  return `${HEADER_PREFIX} Мастер — репозиторий \`SeregaCh/canon\`. Здесь не править: правки — в мастер, синк — скриптом canon-sync. Дата синка: ${date}, canon ${hash7} (${version}).`;
}

class SyncError extends Error {}

function fail(message) {
  throw new SyncError(message);
}

function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, encoding: "buffer", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    const stderr = error && error.stderr ? error.stderr.toString("utf8").trim() : "";
    fail(`git ${args.join(" ")}: ${stderr || (error && error.message) || "ошибка"}`);
  }
}

function gitText(args, cwd) {
  return git(args, cwd).toString("utf8").trim();
}

// Клон canon чужой (владелец — пользователь Пульта): `safe.directory` обязателен, индекс не трогаем. Защита в глубину: чужой
// `.git/config` может исполнять команды из `core.fsmonitor` и хуков при `git status` (`safe.directory` от этого не спасает) —
// оба отключены на каждом вызове.
function gitCanon(args, canonDir) {
  return git(["-c", `safe.directory=${canonDir}`, "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "--no-optional-locks", ...args], canonDir);
}

function gitCanonText(args, canonDir) {
  return gitCanon(args, canonDir).toString("utf8").trim();
}

function parseArgs(argv) {
  const out = { canon: "/srv/canon", repo: ".", files: null, expect: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--canon" || arg === "--repo" || arg === "--files" || arg === "--expect") {
      if (value === undefined || value.startsWith("--")) fail(`у ${arg} нет значения`);
      i += 1;
      if (arg === "--canon") out.canon = value;
      else if (arg === "--repo") out.repo = value;
      else if (arg === "--expect") out.expect = value.toLowerCase();
      else out.files = value.split(",").map((s) => s.trim()).filter((s) => s !== "");
    } else {
      fail(`неизвестный аргумент ${arg}`);
    }
  }
  if (out.expect !== null && !/^[0-9a-f]{7,40}$/u.test(out.expect)) fail(`--expect: не хеш коммита (7–40 hex): ${out.expect}`);
  if (out.files !== null) {
    if (out.files.length === 0) fail("--files пуст");
    for (const f of out.files) if (!CANON_FILES.includes(f)) fail(`${f}: не файл канона (${CANON_FILES.join(", ")})`);
  }
  return out;
}

/** Шапка — первая строка «> **СИНХРО-КОПИЯ.**…» и ОДНА пустая строка за ней. */
function splitSyncHeader(bytes) {
  const text = bytes.toString("latin1");
  if (!bytes.subarray(0, Buffer.byteLength(HEADER_PREFIX)).equals(Buffer.from(HEADER_PREFIX, "utf8"))) {
    return { header: null, body: bytes };
  }
  const nl = bytes.indexOf(0x0a);
  if (nl === -1) return { header: bytes.toString("utf8"), body: Buffer.alloc(0) };
  const header = bytes.subarray(0, nl).toString("utf8");
  let rest = nl + 1;
  if (text.charCodeAt(rest) === 0x0a) rest += 1;
  return { header, body: bytes.subarray(rest) };
}

function versionFromBody(text) {
  const v = /^Версия\s+(\S+)/mu.exec(text);
  if (v) return `v${v[1]}`;
  const r = /^Редакция\s+(\d{4}-\d{2}-\d{2})/mu.exec(text);
  if (r) return `ред. ${r[1]}`;
  return null;
}

function findForbidden(text) {
  return Object.entries(FORBIDDEN)
    .filter(([, ch]) => text.includes(ch))
    .map(([code]) => code);
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function plan({ canonDir, repoDir, requested, expect }) {
  if (!existsSync(canonDir)) fail(`клон canon не найден: ${canonDir}`);
  if (gitCanonText(["status", "--porcelain"], canonDir) !== "") fail("клон canon не чист (есть незакоммиченные изменения)");
  const hash = gitCanonText(["rev-parse", "HEAD"], canonDir);
  const hash7 = hash.slice(0, 7);
  if (expect !== null && !hash.startsWith(expect)) {
    fail(`canon ушёл вперёд: HEAD клона ${hash7}, закреплён ${expect.slice(0, 7)}; повтори по новому сигналу`);
  }
  gitText(["rev-parse", "--show-toplevel"], repoDir);

  const date = todayUtc();
  const errors = [];
  const items = [];
  for (const file of requested ?? CANON_FILES) {
    const copyPath = join(repoDir, file);
    const missing = !existsSync(copyPath);
    if (missing && !REQUIRED_CANON_FILES.includes(file)) {
      continue; // необязательного файла нет в проекте — не создаём и не считаем ошибкой
    }
    let reference;
    try {
      reference = gitCanon(["show", `${hash}:${file}`], canonDir); // по хешу, не по HEAD: клон могут сдвинуть посреди синка
    } catch {
      if (requested !== null) errors.push(`${file}: нет в canon на ${hash7}`);
      continue;
    }
    const text = reference.toString("utf8");
    const bad = findForbidden(text);
    if (bad.length > 0) {
      errors.push(`${file}: в теле canon запрещённые невидимые символы ${bad.join(", ")}`);
      continue;
    }
    const version = versionFromBody(text);
    if (version === null) {
      errors.push(`${file}: в теле нет строки «Версия …» или «Редакция ГГГГ-ММ-ДД …»`);
      continue;
    }
    if (gitText(["status", "--porcelain", "--", file], repoDir) !== "") {
      errors.push(`${file}: в проекте есть незакоммиченные изменения этого файла`);
      continue;
    }
    const current = missing ? null : readFileSync(copyPath);
    const split = current === null ? null : splitSyncHeader(current);
    const upToDate = split !== null && split.header !== null && split.body.equals(reference) && split.header.includes(`canon ${hash7} (`);
    items.push({
      file,
      copyPath,
      version,
      upToDate,
      created: missing,
      original: current,
      next: Buffer.concat([Buffer.from(`${buildHeader(date, hash7, version)}\n\n`, "utf8"), reference]),
    });
  }
  return { hash, hash7, errors, items };
}

function apply(repoDir, { hash7, items }) {
  const changed = items.filter((i) => !i.upToDate);
  const written = [];
  try {
    for (const item of changed) {
      const tmp = `${item.copyPath}.canon-sync.tmp`;
      writeFileSync(tmp, item.next);
      renameSync(tmp, item.copyPath);
      written.push(item);
    }
    const files = changed.map((i) => i.file);
    git(["add", "--", ...files], repoDir);
    git(["commit", "-q", "-m", `Синк канона из SeregaCh/canon ${hash7}: ${files.join(", ")}`, "--", ...files], repoDir);
  } catch (error) {
    for (const item of written) {
      try {
        if (item.original === null) unlinkSync(item.copyPath);
        else writeFileSync(item.copyPath, item.original);
      } catch {
        // восстановление best-effort: исходное сообщение об ошибке важнее
      }
      try {
        unlinkSync(`${item.copyPath}.canon-sync.tmp`);
      } catch {
        // временного файла уже нет
      }
    }
    try {
      git(["reset", "-q", "--", ...changed.map((i) => i.file)], repoDir);
    } catch {
      // индекс не тронут, если add не дошёл
    }
    throw error;
  }
  return changed;
}

function main(argv) {
  const args = parseArgs(argv);
  const canonDir = resolve(args.canon);
  const repoDir = resolve(args.repo);
  const result = plan({ canonDir, repoDir, requested: args.files, expect: args.expect });
  if (result.errors.length > 0) {
    for (const message of result.errors) console.error(`ОШИБКА ${message}`);
    console.error("синк остановлен: ни один файл не изменён, коммита нет");
    return 1;
  }
  if (result.items.length === 0) {
    console.log("изменений 0 (в проекте нет файлов канона)");
    return 0;
  }
  if (args.dryRun) {
    for (const item of result.items) console.log(`${item.file}: ${item.upToDate ? "без изменений" : `${item.created ? "будет создан" : "изменится"} (${item.version})`}`);
    const pending = result.items.filter((i) => !i.upToDate).length;
    console.log(`dry-run: canon ${result.hash7}, изменится ${pending}, ничего не записано, коммита нет`);
    return 0;
  }
  const changed = result.items.some((i) => !i.upToDate) ? apply(repoDir, result) : [];
  for (const item of result.items) console.log(`${item.file}: ${item.upToDate ? "без изменений" : `${item.created ? "создан" : "изменён"} (${item.version})`}`);
  if (changed.length === 0) {
    console.log("изменений 0");
  } else {
    const commit = gitText(["rev-parse", "--short", "HEAD"], repoDir);
    console.log(`синк на canon ${result.hash7}: изменено ${changed.length}, коммит ${commit}; push — отдельной командой`);
  }
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(`ОШИБКА ${error instanceof SyncError ? error.message : error && error.stack ? error.stack : String(error)}`);
  console.error("синк остановлен: ни один файл не изменён, коммита нет");
  process.exitCode = error instanceof SyncError && /аргумент|значения|--files|--expect|не файл канона/u.test(error.message) ? 2 : 1;
}
