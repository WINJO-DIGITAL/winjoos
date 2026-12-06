import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

/**
 * Module boundaries: code outside a module imports it only through its public entry ("@/modules/<name>").
 * Inside a module, use relative imports. This keeps each module's internals free to change.
 */
const boundaries = {
  files: ["src/**/*.{ts,tsx}", "scripts/**/*.ts", "tests/**/*.ts"],
  rules: {
    "no-restricted-imports": ["error", {
      patterns: [{
        group: ["@/modules/*/*"],
        message: "Import a module through its public entry, e.g. \"@/modules/platform\".",
      }],
    }],
  },
};

const config = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  boundaries,
  // Unit tests may reach into a module's internals to test them directly.
  { files: ["tests/unit/**/*.ts"], rules: { "no-restricted-imports": "off" } },
  { ignores: [".next/**", "node_modules/**", "next-env.d.ts", "playwright-report/**", "test-results/**"] },
];

export default config;
