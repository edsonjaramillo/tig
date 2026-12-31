import cloudflare from "@cloudflare/oxlint-config";
import { strict, style } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "oxlint";

export default defineConfig({
  // Later entries win: Effect rules override the Cloudflare preset. `style` adds
  // style-only rules (e.g. new-schema-class) at `warn`; it goes before `strict`
  // so shared rules stay at `error`. `recommended` is omitted: `strict` has the
  // same rules at equal or higher severity.
  extends: [cloudflare, style, strict],
  options: { typeAware: true, typeCheck: true, maxWarnings: 0 },
  env: cloudflare.env,
  ignorePatterns: [...cloudflare.ignorePatterns],
  rules: {
    // Relative imports are extensionless, except JSON, which wouldn't resolve; TypeScript alone
    // misses `import type`.
    "import/extensions": [
      "error",
      "never",
      { ignorePackages: true, checkTypeImports: true, pattern: { json: "always" } },
    ],
    // Many Effect v4 modules (http-api, crypto, jose, sql-pg, platform-bun) are
    // still marked unstable; using them is intentional.
    "effecttsgo/unstable-api-usage": "off",
  },
});
