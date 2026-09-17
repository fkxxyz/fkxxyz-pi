import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";

type ImageToolParams = { path: string };

type RegisteredTool = {
	name: string;
	description: string;
	execute: (
		toolCallId: string,
		params: ImageToolParams,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: { cwd: string },
	) => Promise<{
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: Record<string, unknown>;
	}>;
};

let cwd: string;
let outsideCwd: string;
let homeCwd: string;
let tool: RegisteredTool;

beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "pi-read-image-test-"));
	outsideCwd = await mkdtemp(join(tmpdir(), "pi-read-image-outside-test-"));
	homeCwd = await mkdtemp(join(homedir(), ".pi-read-image-test-"));
	let registered: RegisteredTool | undefined;
	mock.module("typebox", () => ({
		Type: {
			Object: (schema: unknown) => schema,
			String: (schema: unknown) => schema,
		},
	}));
	const { default: readImageExtension } = await import("../extensions/code/tools/read-image.ts");
	readImageExtension({
		registerTool(definition: RegisteredTool) {
			registered = definition;
		},
	} as never);
	if (!registered) throw new Error("read_image tool was not registered");
	tool = registered;
});

afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
	await rm(outsideCwd, { recursive: true, force: true });
	await rm(homeCwd, { recursive: true, force: true });
});

async function createPng(path: string) {
	await writeFile(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABAQMAAADO7O3JAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAADUExURf8AABniCTcAAAABdFJOU4CtXltGAAAAB3RJTUUH6gkRBwkof4bF+QAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wOS0xN1QwNzowOTo0MCswMDowMN9dsfEAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDktMTdUMDc6MDk6NDArMDA6MDCuAAlNAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTA5LTE3VDA3OjA5OjQwKzAwOjAw+RUokgAAAApJREFUCNdjYAAAAAIAAeIhvDMAAAAASUVORK5CYII=", "base64"));
}

function readImage(path: string) {
	return tool.execute("test-call", { path }, undefined, undefined, { cwd });
}

describe("read_image tool", () => {
	test("normalizes a workspace image and returns an image content block", async () => {
		await createPng(join(cwd, "mockup.png"));

		const result = await readImage("mockup.png");

		expect(tool.name).toBe("read_image");
		expect(result.content[0].text).toContain(`Image loaded: ${join(cwd, "mockup.png")} (2x1, normalized from image/png).`);
		expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
		expect(result.content[1].data).toBeTruthy();
		expect(result.details).toMatchObject({ sourceMimeType: "image/png", width: 2, height: 1 });
	});

	test("rejects unsupported and masquerading files", async () => {
		await writeFile(join(cwd, "not-an-image.png"), "<svg xmlns='http://www.w3.org/2000/svg'/>");

		await expect(readImage("not-an-image.png")).rejects.toThrow("Unsupported image format");
	});

	test("accepts an absolute image path outside the workspace", async () => {
		const outsideImage = join(outsideCwd, "outside.png");
		await createPng(outsideImage);

		const result = await readImage(outsideImage);

		expect(result.content[0].text).toContain(`Image loaded: ${outsideImage}`);
		expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
	});

	test("expands a home-relative image path", async () => {
		const homeRelativeImage = join(homeCwd, "home.png");
		await createPng(homeRelativeImage);

		const result = await readImage(`~/${relative(homedir(), homeRelativeImage)}`);

		expect(result.content[0].text).toContain(`Image loaded: ${homeRelativeImage}`);
	});

	test("rejects images larger than the input limit before decoding", async () => {
		const oversized = Buffer.alloc(20 * 1024 * 1024 + 1);
		overSizedPngHeader(oversized);
		await writeFile(join(cwd, "large.png"), oversized);

		await expect(readImage("large.png")).rejects.toThrow("20 MiB input limit");
	});
});

function overSizedPngHeader(bytes: Buffer) {
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}
