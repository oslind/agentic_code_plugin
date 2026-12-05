import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // e2e/results holds the transcripts of real-model runs, with whatever files the model wrote (git-ignored).
  { ignores: ["out/", "node_modules/", "e2e/results/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
