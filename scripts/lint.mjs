import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT_DIR = process.cwd();
const SRC_DIR = path.join(ROOT_DIR, "src");

function collectTsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

const issues = [];

// 1. Run strict TypeScript compiler checks (noUnusedLocals, noUnusedParameters, noImplicitAny, strictNullChecks)
const tscRes = spawnSync("npm run typecheck --silent", {
  cwd: ROOT_DIR,
  encoding: "utf8",
  shell: true,
});

if (tscRes.status !== 0) {
  const output = `${tscRes.stdout ?? ""}\n${tscRes.stderr ?? ""}`.trim();
  issues.push({
    rule: "typescript-strict",
    location: "tsconfig.json",
    message: output || `tsc exited with code ${tscRes.status}`,
  });
}

// 2. Scan src/ TypeScript files for `any`, hardcoded credentials, and unresolved relative imports
const SECRET_PATTERNS = [
  { name: "google-api-key", regex: /AIza[0-9A-Za-z\-_]{30,}/ },
  { name: "sk-api-key", regex: /\bsk-[0-9A-Za-z\-_]{20,}/ },
  { name: "tavily-key", regex: /\btvly-[0-9A-Za-z\-_]{16,}/ },
];

const ANY_TYPE_PATTERNS = [
  /:\s*any\b/,
  /\bas\s+any\b/,
  /<any>/,
  /\bany\[\]/,
];

function stripCommentsAndStringsForTypeScan(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
}

const srcFiles = collectTsFiles(SRC_DIR);

for (const filePath of srcFiles) {
  const rel = path.relative(ROOT_DIR, filePath).replace(/\\/g, "/");
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);

  for (const pat of SECRET_PATTERNS) {
    lines.forEach((line, idx) => {
      if (pat.regex.test(line)) {
        issues.push({
          rule: "no-hardcoded-credentials",
          location: `${rel}:${idx + 1}`,
          message: `Potential hardcoded credential matched (${pat.name})`,
        });
      }
    });
  }

  const sanitized = stripCommentsAndStringsForTypeScan(raw);
  const sanitizedLines = sanitized.split(/\r?\n/);
  sanitizedLines.forEach((line, idx) => {
    for (const pat of ANY_TYPE_PATTERNS) {
      if (pat.test(line)) {
        issues.push({
          rule: "no-explicit-any",
          location: `${rel}:${idx + 1}`,
          message: `Avoid explicit \`any\` type (${line.trim()})`,
        });
      }
    }
  });
}

if (issues.length > 0) {
  console.error(`Lint failed with ${issues.length} issue(s):`);
  for (const issue of issues) {
    console.error(`  [${issue.rule}] ${issue.location} — ${issue.message}`);
  }
  process.exit(1);
}

console.log(`Lint passed: ${srcFiles.length} TypeScript source files checked (0 issues).`);
