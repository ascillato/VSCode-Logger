import { defineConfig, globalIgnores } from "eslint/config";
import typescriptEslint from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import prettier from "eslint-plugin-prettier";
import spellcheck from "eslint-plugin-spellcheck";
import globals from "globals";
import { fixupPluginRules } from "@eslint/compat";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import js from "@eslint/js";

// The CommonJS entry point supports the named exports in minimatch 11.
const { FlatCompat } = createRequire(import.meta.url)("@eslint/eslintrc");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
  recommendedConfig: js.configs.recommended,
  allConfig: js.configs.all,
});
const spellcheckCompat = fixupPluginRules(spellcheck);

const spellcheckSkipWords = [
  "ssh",
  "webview",
  "logger",
  "vscode",
  "ssh2",
  "aes256",
  "tsconfig",
  "prepublish",
  "bastion",
  "websocket",
  "sudo",
  "syslog",
  "changelog",
  "readonly",
  "globals",
  "compat",
  "Compat",
  "vsix",
  "mjs",
  "cjs",
  "ecma",
  "lang",
  "tsx",
  "vitest",
  "Scillato",
  "Dropdown",
  "dataset",
  "idx",
  "keydown",
  "contextmenu",
  "beforeunload",
  "Rect",
  "behaviour",
  "debounce",
  "Debounces",
  "num",
  "cancelled",
  "resize",
  "Debounced",
  "Rehydrates",
  "Passphrase",
  "Passphrases",
  "Workspace",
  "workspace",
  "stderr",
  "whoami",
  "uri",
  "Uri",
  "Uint8",
  "Webviews",
  "sftp",
  "Sftp",
  "cmd",
  "tooltip",
  "Verifier",
  "homedir",
  "keygen",
  "svg",
  "csp",
  "href",
  "cspell",
  "xml",
  "xmlns",
  "checksum",
  "journalctl",
  "msg",
  "readdir",
  "tdd",
  "Microtask",
  "pseudoterminal",
  "Pseudoterminal",
  "dst",
  "stdout",
  "treeitem",
  "txt",
  "utf8",
  "lifecycles",
  "reconnection",
  "getent",
  "passwd",
  "Scallant",
  "Zabcdefghijklmnopqrstuvwxyz0123456789",
  "checkbox",
  "thead",
  "tbody",
  "textarea",
  "tri",
  "triState",
  "mousemove",
  "mouseup",
  "mousedown",
  "resizer",
  "resizable",
  "31mred",
  "systemctl",
  "linux",
  "maxdepth",
  "iname",
  "atime",
  "ctime",
  "mtime",
  "abc",
  "ugo",
  "tooltips",
  "resizes",
  "reposts",
  "filesystem",
  "rwxr",
  "printf",
  "uptime",
  "31mexit",
  "mcp",
  "Mcp",
  "systemd",
  "uname",
  "pid",
  "pcpu",
  "pmem",
  "proc",
  "meminfo",
  "lntu",
  "idempotently",
  "loopback",
  "algos",
  "cpu",
  "der",
  "ecdh",
  "kex",
  "mlkem",
  "mlkem768x25519",
  "mlkem768nistp256",
  "mlkem1024nistp384",
  "mldsa44",
  "secp384r1",
  "sntrup761",
  "sntrup761x25519",
  "ntru",
  "kem",
  "oqs",
  "liboqs",
  "eddsa",
  "pbkdf",
  "pkcs8",
  "dss",
  "pos",
  "decrypted",
  "openssh",
  "mts",
  "publickey",
  "rsa",
  "spki"
];

export default defineConfig([
  globalIgnores([
    "**/node_modules/",
    "**/out/",
    "**/dist/",
    "**/coverage/",
    "**/.vscode-test/",
    "**/.github/",
    "**/.vscode/",
    "**/docs/",
    "**/*.vsix",
    "**/*.md",
    "**/*.css",
    "**/*.json",
    "eslint.config.mjs",
  ]),

  // -------------------------
  // JS / MJS / CJS (no TS project)
  // -------------------------
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      ecmaVersion: "latest",
      sourceType: "module",
    },
    plugins: { prettier, spellcheck: spellcheckCompat },
    rules: {
      "prettier/prettier": "error",
      "spellcheck/spell-checker": [
        "error",
        {
          lang: "en_US",
          identifiers: false,
          templates: true,
          skipWords: spellcheckSkipWords,
          skipIfMatch: ["https?:\\\/\\\/[^\\s]+", "^[A-Za-z0-9]{10,}$"],
          minLength: 3,
        },
      ],
      "no-console": "off",
    },
  },

  // -------------------------
  // TypeScript (type-aware)
  // -------------------------
  {
    files: ["**/*.{ts,tsx}", "src/**/*.mts"],
    extends: compat.extends(
      "eslint:recommended",
      "plugin:@typescript-eslint/recommended",
      "plugin:@typescript-eslint/recommended-requiring-type-checking",
      "plugin:prettier/recommended",
    ),
    plugins: {
      "@typescript-eslint": typescriptEslint,
      prettier,
      spellcheck: spellcheckCompat,
    },
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parser: tsParser,
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: {
        project: "./tsconfig.eslint.json",
        tsconfigRootDir: __dirname,
        warnOnUnsupportedTypeScriptVersion: false,
      },
    },
    rules: {
      "@typescript-eslint/explicit-function-return-type": "warn",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/consistent-type-imports": "error",
      "no-console": "off",
      "prettier/prettier": "error",
      "spellcheck/spell-checker": [
        "warn",
        {
          lang: "en_US",
          identifiers: false,
          templates: true,
          skipWords: spellcheckSkipWords,
          skipIfMatch: ["https?:\\\/\\\/[^\\s]+", "^[A-Za-z0-9]{10,}$"],
          minLength: 3,
        },
      ],
    },
  },

  // -------------------------
  // Tests (relaxed rules)
  // -------------------------
  {
    files: ["tests/**/*.{ts,tsx}", "test/**/*.{ts,tsx}", "vitest.config.mts"],
    rules: {
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
    },
  },
]);
