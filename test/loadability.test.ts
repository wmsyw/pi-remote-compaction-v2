import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));

function localPiCli(): string {
	return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/dist/cli.js"));
}

describe("extension loader", () => {
	it("loads through Pi's global jiti loader without deep-import failures", () => {
		const piPath = existsSync("/opt/homebrew/bin/pi") ? "/opt/homebrew/bin/pi" : localPiCli();
		const result = Bun.spawnSync({
			cmd: [
				piPath,
				"--no-extensions",
				"--extension",
				extensionPath,
				"--offline",
				"--list-models",
			],
			cwd: "/tmp",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = new TextDecoder().decode(result.stdout);
		const stderr = new TextDecoder().decode(result.stderr);
		const output = `${stdout}\n${stderr}`;

		expect(result.exitCode, output).toBe(0);
		expect(output).not.toMatch(/Failed to load extension/i);
	});
});
