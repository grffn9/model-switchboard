import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules", "data"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["public/**/*.js"],
    languageOptions: {
      globals: {
        document: "readonly",
        window: "readonly",
        fetch: "readonly",
        FileReader: "readonly",
        TextDecoder: "readonly",
        AbortController: "readonly",
        console: "readonly",
        setInterval: "readonly",
      },
    },
  },
);
