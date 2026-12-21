#!/usr/bin/env node
/**
 * Asserts that every Markdown file under docs/ is linked from docs/README.md
 * (#741). docs/README.md is the documentation index; a document that is not
 * linked from it is effectively undiscoverable.
 *
 * Run directly (`node scripts/check-docs-index.js`). Exits non-zero and prints
 * a diagnostic when a docs file is missing from the index.
 */

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const DOCS_DIR = path.join(REPO_ROOT, "docs");
const INDEX_FILE = path.join(DOCS_DIR, "README.md");

/** Recursively returns every .md file under `dir`, as paths relative to docs/. */
function listMarkdownFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(path.relative(DOCS_DIR, fullPath).split(path.sep).join("/"));
    }
  }
  return files;
}

/** Returns the set of docs-relative paths linked from the index. */
function linkedDocs(markdown) {
  const linked = new Set();
  const linkPattern = /\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = linkPattern.exec(markdown)) !== null) {
    let target = match[1].trim();
    // Drop an optional title: `path.md "title"` and angle brackets.
    target = target.replace(/^<|>$/g, "").split(/\s+/)[0];
    // Ignore anchors and external URLs.
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
    target = target.split("#")[0];
    if (!target) continue;

    const resolved = path.resolve(DOCS_DIR, target);
    const relative = path.relative(DOCS_DIR, resolved).split(path.sep).join("/");
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
      linked.add(relative);
    }
  }
  return linked;
}

function main() {
  const indexMarkdown = fs.readFileSync(INDEX_FILE, "utf8");
  const linked = linkedDocs(indexMarkdown);
  const files = listMarkdownFiles(DOCS_DIR).filter((file) => file !== "README.md");
  const missing = files.filter((file) => !linked.has(file)).sort();

  if (missing.length > 0) {
    console.error("Docs files missing from docs/README.md:\n");
    for (const file of missing) {
      console.error(`- docs/${file}`);
    }
    console.error("\nAdd a link to each file in docs/README.md under the right section.");
    process.exit(1);
  }

  console.log(`OK: all ${files.length} docs files are linked from docs/README.md.`);
}

main();
