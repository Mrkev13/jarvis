import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // MRK-219 (P6): HTTP jen přes lib/api.ts (apiFetch). ESLint parsuje TS/TSX včetně JSX, takže text ani
  // komentáře neplaší a výraz ve {…} se počítá. Výjimka jen řádkovým eslint-disable se zdůvodněním.
  {
    files: ["**/*.{ts,tsx}"],
    ignores: ["lib/api.ts", "proxy.ts", "**/*.test.*", "scripts/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.type='Identifier'][callee.name='fetch']",
          message: "P6: volej API přes apiFetch z lib/api.ts (MRK-219).",
        },
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.object.name=/^(window|globalThis|self)$/][callee.property.name='fetch']",
          message: "P6: volej API přes apiFetch z lib/api.ts (MRK-219).",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
