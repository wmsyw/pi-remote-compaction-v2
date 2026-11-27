import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";

const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));

function localPiCli(): string {
	return fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
}

describe("extension loader", () => {
	it("loads through the pinned Pi 1.6.1 loader without deep-import failures", () => {
		const piPath = localPiCli();
		const result = Bun.spawnSync({
			cmd: [
				process.execPath,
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
		expect(output).not.toMatch(/host-provided.*(dependencies|peerDependencies)|non-wildcard/i);
	});
});
