import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
  {
    // #695: every backend call must go through apiFetch() (or
    // fetchWithRetry(), which delegates to it) so credentials, bearer tokens
    // and URL resolution stay consistent across the app.
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.name='fetch'] > TemplateLiteral[quasis.0.value.raw=''][expressions.0.name='API_URL']",
          message:
            "Use apiFetch() from '@/lib/api' instead of calling fetch() directly with API_URL.",
        },
      ],
    },
  },
]);

export default eslintConfig;
