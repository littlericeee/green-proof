import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config from "../playwright.config.js";
import { defineConfig } from "@playwright/test";

const outputDir = process.env.TEST_WORKER_INDEX && process.env.GREEN_PROOF_TEST_OUTPUT || mkdtempSync(join(tmpdir(), "green-proof-playwright-"));
process.env.GREEN_PROOF_TEST_OUTPUT = outputDir;
export default defineConfig({ ...config, testDir: "./e2e", outputDir });
