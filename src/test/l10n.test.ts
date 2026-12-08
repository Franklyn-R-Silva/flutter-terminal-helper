// src/test/l10n.test.ts
// Guards translation completeness: every localizable string in the catalog
// (category names + command descriptions), every literal vscode.l10n.t("…")
// in the source and every manifest %key% must have a pt-BR entry, so nothing
// ships untranslated.

import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { FLUTTER_COMMAND_CATEGORIES } from "../data/flutter_commands_categorized";

// out/test/l10n.test.js → repo root is two levels up.
const repoRoot = path.resolve(__dirname, "..", "..");
const bundlePath = path.join(repoRoot, "l10n", "bundle.l10n.pt-br.json");

suite("pt-BR localization coverage", () => {
  const bundle: Record<string, string> = JSON.parse(
    fs.readFileSync(bundlePath, "utf8")
  );

  test("every category name is translated", () => {
    const missing = FLUTTER_COMMAND_CATEGORIES.map((c) => c.name).filter(
      (name) => !(name in bundle)
    );
    assert.deepStrictEqual(missing, [], `missing category translations`);
  });

  test("every command description is translated", () => {
    const missing = new Set<string>();
    for (const category of FLUTTER_COMMAND_CATEGORIES) {
      for (const cmd of category.commands) {
        if (!(cmd.description in bundle)) {
          missing.add(cmd.description);
        }
      }
    }
    assert.deepStrictEqual(
      [...missing],
      [],
      "missing description translations"
    );
  });

  test("every literal vscode.l10n.t() string is translated", () => {
    const srcDir = path.join(repoRoot, "src");
    const missing: string[] = [];
    for (const file of fs.readdirSync(srcDir, { recursive: true })) {
      const name = String(file);
      if (!name.endsWith(".ts") || name.startsWith(`test${path.sep}`)) {
        continue;
      }
      const code = fs.readFileSync(path.join(srcDir, name), "utf8");
      // First argument when it is a string literal ('…' or "…", no escapes in our sources).
      for (const m of code.matchAll(/l10n\.t\(\s*(["'])(.*?)\1/gs)) {
        if (!(m[2] in bundle)) {
          missing.push(m[2]);
        }
      }
    }
    assert.deepStrictEqual(missing, [], "missing runtime translations");
  });

  test("package.nls.json and package.nls.pt-br.json have the same keys", () => {
    const keys = (file: string) =>
      Object.keys(
        JSON.parse(fs.readFileSync(path.join(repoRoot, file), "utf8"))
      ).sort();
    assert.deepStrictEqual(
      keys("package.nls.pt-br.json"),
      keys("package.nls.json")
    );
  });

  test("no translation value is empty", () => {
    for (const [key, value] of Object.entries(bundle)) {
      assert.ok(value.length > 0, `empty translation for "${key}"`);
    }
  });
});
