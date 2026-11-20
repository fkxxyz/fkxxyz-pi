import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";

const DESCRIPTION = `Use the \`apply_patch\` tool to edit files. Your patch language is a stripped‑down, file‑oriented diff format designed to be easy to parse and safe to apply. You can think of it as a high‑level envelope:

*** Begin Patch
[ one or more file sections ]
*** End Patch

Within that envelope, you get a sequence of file operations.
You MUST include a header to specify the action you are taking.
Each operation starts with one of three headers:

*** Add File: <path> - create a new file. Every following line is a + line (the initial contents).
*** Delete File: <path> - remove an existing file. Nothing follows.
*** Update File: <path> - patch an existing file in place (optionally with a rename).

Example patch:

\`\`\`
*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Update File: src/app.py
*** Move to: src/main.py
@@ def greet():
-print("Hi")
+print("Hello, world!")
*** Delete File: obsolete.txt
*** End Patch
\`\`\`

It is important to remember:

- You must include a header with your intended action (Add/Delete/Update)
- You must prefix new lines with \`+\` even when creating a file
- Patch paths may be relative to the current workspace or absolute. Relative paths are resolved against the current workspace and may include \`..\`.
- Pass \`dryRun\` to validate a patch and preview its diff without writing any file.`;

const BEGIN_MARKER = "*** Begin Patch";
const END_MARKER = "*** End Patch";
const ADD_PREFIX = "*** Add File:";
const DELETE_PREFIX = "*** Delete File:";
const UPDATE_PREFIX = "*** Update File:";
const MOVE_PREFIX = "*** Move to:";

const Parameters = Type.Object({
	patchText: Type.String({ description: "The full patch text that describes all changes to be made" }),
	dryRun: Type.Optional(
		Type.Boolean({ description: "Validate the patch and return its diff without writing any file." }),
	),
});

type PatchLine = { kind: "context" | "delete" | "add"; text: string };

type UpdateFileChunk = {
	changeContext?: string;
	lines: PatchLine[];
	isEndOfFile?: boolean;
};

type Hunk =
	| { type: "add"; path: string; contents: string }
	| { type: "delete"; path: string }
	| { type: "update"; path: string; movePath?: string; chunks: UpdateFileChunk[] };

/** One physical line of a file: its text without the terminator, and the terminator it actually had. */
type Line = { text: string; eol: string };

type TextFile = { text: string; bom: boolean };

type Replacement = { start: number; oldLength: number; lines: Line[] };

type FileChange = {
	filePath: string;
	oldContent: string;
	newContent: string;
	type: "add" | "update" | "delete" | "move";
	movePath?: string;
	diff: string;
	additions: number;
	deletions: number;
	bom: boolean;
};

type PlannedState = { filePath: string; text: string; bom: boolean; exists: boolean };

function isFileSectionHeader(line: string): boolean {
	return line.startsWith(ADD_PREFIX) || line.startsWith(DELETE_PREFIX) || line.startsWith(UPDATE_PREFIX);
}

function stripHeredoc(input: string): string {
	const heredocMatch = input.match(/^(?:cat\s+)?<<['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\1\s*$/);
	if (heredocMatch) return heredocMatch[2];
	return input;
}

function requirePath(line: string, prefix: string, lineNumber: number): string {
	const value = line.slice(prefix.length).trim();
	if (!value) throw new Error(`Invalid patch line ${lineNumber}: missing path after '${prefix}'`);
	return value;
}

function parseAddFileContent(
	lines: string[],
	startIdx: number,
	endIdx: number,
): { contents: string; nextIdx: number } {
	const contentLines: string[] = [];
	let i = startIdx;

	while (i < endIdx) {
		const line = lines[i];
		if (line.startsWith("+")) {
			contentLines.push(line.slice(1));
		} else if (line.trim() === "") {
			break;
		} else {
			throw new Error(`Invalid add file line: ${line}`);
		}
		i++;
	}

	return { contents: contentLines.join("\n"), nextIdx: i };
}

function parseUpdateFileChunks(
	lines: string[],
	startIdx: number,
	endIdx: number,
): { chunks: UpdateFileChunk[]; nextIdx: number } {
	const chunks: UpdateFileChunk[] = [];
	let i = startIdx;

	while (i < endIdx) {
		const line = lines[i];

		if (isFileSectionHeader(line)) break;
		if (line.trim() === "") {
			i++;
			continue;
		}
		if (!line.startsWith("@@")) throw new Error(`Invalid update section line: ${line}`);

		const changeContext = line.slice(2).trim() || undefined;
		i++;

		const ops: PatchLine[] = [];
		let isEndOfFile = false;

		while (i < endIdx) {
			const changeLine = lines[i];

			if (changeLine === "*** End of File") {
				isEndOfFile = true;
				i++;
				break;
			}
			if (changeLine.startsWith("@@") || isFileSectionHeader(changeLine)) break;
			// A blank line ends the chunk; the outer loop decides whether it is a separator or an error.
			if (changeLine.trim() === "") break;

			if (changeLine.startsWith(" ")) ops.push({ kind: "context", text: changeLine.slice(1) });
			else if (changeLine.startsWith("-")) ops.push({ kind: "delete", text: changeLine.slice(1) });
			else if (changeLine.startsWith("+")) ops.push({ kind: "add", text: changeLine.slice(1) });
			else throw new Error(`Invalid update line: ${changeLine}`);

			i++;
		}

		chunks.push({ changeContext, lines: ops, isEndOfFile: isEndOfFile || undefined });
	}

	return { chunks, nextIdx: i };
}

/**
 * Parses the patch envelope. Unrecognised lines are an error rather than something to skip: silently
 * dropping a malformed section would report success while leaving that file untouched.
 */
function parsePatch(patchText: string): { hunks: Hunk[] } {
	const cleaned = stripHeredoc(patchText.trim()).replace(/\r\n/g, "\n");
	const lines = cleaned.split("\n");

	const beginIdx = lines.findIndex((line) => line.trim() === BEGIN_MARKER);
	const endIdx = lines.findIndex((line) => line.trim() === END_MARKER);

	if (beginIdx === -1 || endIdx === -1 || beginIdx >= endIdx) {
		throw new Error("Invalid patch format: missing Begin/End markers");
	}

	const hunks: Hunk[] = [];
	let i = beginIdx + 1;

	while (i < endIdx) {
		const line = lines[i];
		const lineNumber = i + 1;

		if (line.trim() === "") {
			i++;
			continue;
		}

		if (line.startsWith(ADD_PREFIX)) {
			const filePath = requirePath(line, ADD_PREFIX, lineNumber);
			const { contents, nextIdx } = parseAddFileContent(lines, i + 1, endIdx);
			hunks.push({ type: "add", path: filePath, contents });
			i = nextIdx;
			continue;
		}

		if (line.startsWith(DELETE_PREFIX)) {
			const filePath = requirePath(line, DELETE_PREFIX, lineNumber);
			hunks.push({ type: "delete", path: filePath });
			i++;
			continue;
		}

		if (line.startsWith(UPDATE_PREFIX)) {
			const filePath = requirePath(line, UPDATE_PREFIX, lineNumber);
			let movePath: string | undefined;
			let nextIdx = i + 1;

			if (nextIdx < endIdx && lines[nextIdx].startsWith(MOVE_PREFIX)) {
				movePath = requirePath(lines[nextIdx], MOVE_PREFIX, nextIdx + 1);
				nextIdx++;
			}

			const { chunks, nextIdx: afterChunks } = parseUpdateFileChunks(lines, nextIdx, endIdx);
			hunks.push({ type: "update", path: filePath, movePath, chunks });
			i = afterChunks;
			continue;
		}

		throw new Error(`Invalid patch line ${lineNumber}: ${lines[i]}`);
	}

	return { hunks };
}

function splitBom(content: string): { text: string; bom: boolean } {
	if (content.startsWith("\uFEFF")) return { text: content.slice(1), bom: true };
	return { text: content, bom: false };
}

function joinBom(content: string, bom: boolean): string {
	return bom ? `\uFEFF${content}` : content;
}

/** Splits text into lines that each remember the exact terminator they had, so untouched lines stay byte-identical. */
function splitLines(text: string): Line[] {
	const lines: Line[] = [];
	let start = 0;

	while (start < text.length) {
		const newlineIdx = text.indexOf("\n", start);
		if (newlineIdx === -1) {
			lines.push({ text: text.slice(start), eol: "" });
			break;
		}
		const hasCR = newlineIdx > start && text[newlineIdx - 1] === "\r";
		lines.push({
			text: text.slice(start, hasCR ? newlineIdx - 1 : newlineIdx),
			eol: hasCR ? "\r\n" : "\n",
		});
		start = newlineIdx + 1;
	}

	return lines;
}

function joinLines(lines: Line[]): string {
	let text = "";
	for (const line of lines) text += line.text + line.eol;
	return text;
}

function dominantEol(lines: Line[]): string {
	let crlf = 0;
	let lf = 0;

	for (const line of lines) {
		if (line.eol === "\r\n") crlf++;
		else if (line.eol === "\n") lf++;
	}

	return crlf > lf ? "\r\n" : "\n";
}

function normalizeUnicode(str: string): string {
	return str
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u202F\u205F\u3000]/g, " ")
		.replace(/\u00A0/g, " ")
		.replace(/\u2026/g, "...");
}

function normalizeForCompare(str: string): string {
	return normalizeUnicode(str.trim());
}

type Comparator = (a: string, b: string) => boolean;

function findMatches(
	lines: string[],
	pattern: string[],
	startIndex: number,
	compare: Comparator,
	eof: boolean,
): number[] {
	const matches: number[] = [];

	if (eof) {
		const fromEnd = lines.length - pattern.length;
		if (fromEnd >= startIndex) {
			let matched = true;
			for (let j = 0; j < pattern.length; j++) {
				if (!compare(lines[fromEnd + j], pattern[j])) {
					matched = false;
					break;
				}
			}
			if (matched) matches.push(fromEnd);
		}

		return matches;
	}

	for (let i = Math.max(0, startIndex); i <= lines.length - pattern.length; i++) {
		let matched = true;
		for (let j = 0; j < pattern.length; j++) {
			if (!compare(lines[i + j], pattern[j])) {
				matched = false;
				break;
			}
		}
		if (matched) matches.push(i);
	}

	return matches;
}

function firstUniqueMatch(matches: number[]): number {
	if (matches.length === 0) return -1;
	if (matches.length > 1) return -2;
	return matches[0];
}

/**
 * Locates `pattern` with decreasing strictness: exact, then ignoring trailing whitespace, then
 * ignoring surrounding whitespace, then also normalising typographic punctuation. Each level must
 * match exactly one location; two candidates are reported as ambiguous rather than guessed at.
 */
function seekSequence(lines: string[], pattern: string[], startIndex: number, eof = false): number {
	if (pattern.length === 0) return -1;

	const exact = firstUniqueMatch(findMatches(lines, pattern, startIndex, (a, b) => a === b, eof));
	if (exact !== -1) return exact;

	const rstrip = firstUniqueMatch(
		findMatches(lines, pattern, startIndex, (a, b) => a.trimEnd() === b.trimEnd(), eof),
	);
	if (rstrip !== -1) return rstrip;

	const trim = firstUniqueMatch(
		findMatches(lines, pattern, startIndex, (a, b) => a.trim() === b.trim(), eof),
	);
	if (trim !== -1) return trim;

	return firstUniqueMatch(
		findMatches(lines, pattern, startIndex, (a, b) => normalizeForCompare(a) === normalizeForCompare(b), eof),
	);
}

function quoteLine(line: string): string {
	const shown = line.length > 120 ? `${line.slice(0, 117)}...` : line;
	return JSON.stringify(shown);
}

function describeCandidates(lines: string[], pattern: string[], startIndex: number): string {
	if (pattern.length === 0) return "";

	const numbers: number[] = [];
	for (let i = Math.max(0, startIndex); i <= lines.length - pattern.length; i++) {
		let matched = true;
		for (let j = 0; j < pattern.length; j++) {
			if (normalizeForCompare(lines[i + j]) !== normalizeForCompare(pattern[j])) {
				matched = false;
				break;
			}
		}
		if (matched) numbers.push(i + 1);
	}

	if (numbers.length < 2) return "";

	const shown = numbers.slice(0, 5).map((number) => `line ${number}`);
	const suffix = numbers.length > 5 ? ", ..." : "";
	return `\nCandidate locations: ${shown.join(", ")}${suffix}. Add more context lines or a '@@' anchor to disambiguate.`;
}

function sharedPrefixLength(a: string, b: string): number {
	const limit = Math.min(a.length, b.length);
	let i = 0;
	while (i < limit && a[i] === b[i]) i++;
	return i;
}

function describeNearest(lines: string[], pattern: string[], startIndex: number): string {
	if (pattern.length === 0) return "";

	let bestIndex = -1;
	let bestScore = 0;

	for (let i = Math.max(0, startIndex); i < lines.length; i++) {
		let score = 0;
		while (
			score < pattern.length &&
			i + score < lines.length &&
			normalizeForCompare(lines[i + score]) === normalizeForCompare(pattern[score])
		) {
			score++;
		}
		if (score > bestScore) {
			bestScore = score;
			bestIndex = i;
		}
	}

	if (bestIndex >= 0 && bestScore > 0) {
		const expectedLine = pattern[bestScore] ?? "";
		const actualLine = lines[bestIndex + bestScore] ?? "";
		return `\nNearest candidate is at line ${bestIndex + 1}, matching ${bestScore} of ${pattern.length} lines.\n  expected: ${quoteLine(expectedLine)}\n  actual:   ${quoteLine(actualLine)}`;
	}

	// No line matched at all: fall back to the line that shares the longest run with the first expected
	// line, which is what a single-line typo looks like.
	const expectedLine = pattern[0] ?? "";
	let candidate = -1;
	let shared = 0;

	for (let i = Math.max(0, startIndex); i < lines.length; i++) {
		const score = sharedPrefixLength(lines[i], expectedLine);
		if (score > shared) {
			shared = score;
			candidate = i;
		}
	}

	if (candidate < 0 || shared === 0) return "";

	const actualLine = lines[candidate];
	return `\nNearest candidate is at line ${candidate + 1}: the first ${shared} character(s) match, then they differ.\n  expected: ${quoteLine(expectedLine)}\n  actual:   ${quoteLine(actualLine)}`;
}

function trimTrailingEmptyContext(ops: PatchLine[]): PatchLine[] | null {
	const last = ops[ops.length - 1];
	if (!last || last.kind === "add" || last.text !== "") return null;
	return ops.slice(0, -1);
}

function oldLinesOf(ops: PatchLine[]): string[] {
	return ops.filter((op) => op.kind !== "add").map((op) => op.text);
}

/**
 * Builds the replacement for one matched region. Context lines are copied from the source line they
 * matched, so their exact bytes survive even when the patch text spelled them differently; only added
 * lines take their text from the patch.
 */
function buildReplacementLines(
	ops: PatchLine[],
	start: number,
	regionLength: number,
	source: Line[],
	fallbackEol: string,
): Line[] {
	const regionEnd = start + regionLength;
	const regionEol =
		regionLength > 0
			? source[regionEnd - 1].eol
			: start > 0
				? source[start - 1].eol
				: (source[start]?.eol ?? fallbackEol);
	const addedEol = regionEol || fallbackEol;

	const result: Line[] = [];
	let cursor = start;

	for (const op of ops) {
		if (op.kind === "context") {
			const line = source[cursor];
			if (!line) throw new Error("internal error: context line outside the matched region");
			result.push(line);
			cursor++;
		} else if (op.kind === "delete") {
			cursor++;
		} else {
			result.push({ text: op.text, eol: addedEol });
		}
	}

	return result;
}

function computeReplacements(source: Line[], filePath: string, chunks: UpdateFileChunk[]): Replacement[] {
	const texts = source.map((line) => line.text);
	const fallbackEol = dominantEol(source);
	const replacements: Replacement[] = [];
	let lineIndex = 0;

	for (const chunk of chunks) {
		let contextIndex = -1;

		if (chunk.changeContext) {
			const found = seekSequence(texts, [chunk.changeContext], lineIndex);
			if (found === -2) {
				throw new Error(
					`Ambiguous context '${chunk.changeContext}' in ${filePath}${describeCandidates(texts, [chunk.changeContext], lineIndex)}`,
				);
			}
			if (found === -1) {
				throw new Error(
					`Failed to find context '${chunk.changeContext}' in ${filePath}${describeNearest(texts, [chunk.changeContext], lineIndex)}`,
				);
			}
			lineIndex = found + 1;
			contextIndex = found;
		}

		if (oldLinesOf(chunk.lines).length === 0) {
			// A chunk with no old lines inserts at its anchor when it has one, and at the end of the file otherwise.
			const insertionIndex = contextIndex >= 0 ? contextIndex + 1 : source.length;
			replacements.push({
				start: insertionIndex,
				oldLength: 0,
				lines: buildReplacementLines(chunk.lines, insertionIndex, 0, source, fallbackEol),
			});
			lineIndex = insertionIndex;
			continue;
		}

		let ops = chunk.lines;
		let pattern = oldLinesOf(ops);
		let matched = seekSequence(texts, pattern, lineIndex, chunk.isEndOfFile === true);

		if (matched === -1) {
			// A trailing empty context line usually stands for the file's final newline, which is not a line of its own.
			const trimmed = trimTrailingEmptyContext(ops);
			if (trimmed) {
				const trimmedPattern = oldLinesOf(trimmed);
				if (trimmedPattern.length > 0) {
					const retried = seekSequence(texts, trimmedPattern, lineIndex, chunk.isEndOfFile === true);
					if (retried !== -1) {
						ops = trimmed;
						pattern = trimmedPattern;
						matched = retried;
					}
				}
			}
		}

		if (matched === -2) {
			throw new Error(
				`Ambiguous match for expected lines in ${filePath}:\n${pattern.join("\n")}${describeCandidates(texts, pattern, lineIndex)}`,
			);
		}
		if (matched === -1) {
			throw new Error(
				`Failed to find expected lines in ${filePath}:\n${pattern.join("\n")}${describeNearest(texts, pattern, lineIndex)}`,
			);
		}

		replacements.push({
			start: matched,
			oldLength: pattern.length,
			lines: buildReplacementLines(ops, matched, pattern.length, source, fallbackEol),
		});
		lineIndex = matched + pattern.length;
	}

	replacements.sort((a, b) => a.start - b.start);
	return replacements;
}

function deriveNewContentsFromChunks(
	filePath: string,
	source: TextFile,
	chunks: UpdateFileChunk[],
): { text: string; bom: boolean } {
	const { text: withoutBom, bom: innerBom } = splitBom(source.text);
	const bom = source.bom || innerBom;
	const lines = splitLines(withoutBom);
	const fallbackEol = dominantEol(lines);

	const replacements = computeReplacements(lines, filePath, chunks);
	const result = [...lines];

	for (let i = replacements.length - 1; i >= 0; i--) {
		const replacement = replacements[i];
		result.splice(replacement.start, replacement.oldLength, ...replacement.lines);
	}

	// Only the last line of a file may be unterminated; a line that used to end the file keeps that shape.
	for (let i = 0; i < result.length - 1; i++) {
		if (result[i].eol === "") result[i].eol = fallbackEol;
	}
	if (result.length > 0 && !withoutBom.endsWith("\n")) {
		result[result.length - 1].eol = "";
	}

	return { text: joinLines(result), bom };
}

function countChanges(oldContent: string, newContent: string): { additions: number; deletions: number } {
	const oldLines = oldContent.length === 0 ? [] : oldContent.split("\n");
	const newLines = newContent.length === 0 ? [] : newContent.split("\n");
	const maxLen = Math.max(oldLines.length, newLines.length);
	let additions = 0;
	let deletions = 0;

	for (let i = 0; i < maxLen; i++) {
		const oldLine = oldLines[i];
		const newLine = newLines[i];
		if (oldLine === newLine) continue;
		if (oldLine !== undefined) deletions++;
		if (newLine !== undefined) additions++;
	}

	return { additions, deletions };
}

function createTwoFilesPatch(filePath: string, oldContent: string, newContent: string): string {
	const oldLines = oldContent.length === 0 ? [] : oldContent.split("\n");
	const newLines = newContent.length === 0 ? [] : newContent.split("\n");
	const m = oldLines.length;
	const n = newLines.length;
	const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));

	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}

	const body: string[] = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (oldLines[i] === newLines[j]) {
			body.push(` ${oldLines[i]}`);
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			body.push(`-${oldLines[i]}`);
			i++;
		} else {
			body.push(`+${newLines[j]}`);
			j++;
		}
	}
	while (i < m) body.push(`-${oldLines[i++]}`);
	while (j < n) body.push(`+${newLines[j++]}`);

	if (!body.some((line) => line.startsWith("+") || line.startsWith("-"))) return "";
	return [`--- ${filePath}`, `+++ ${filePath}`, `@@ -1 +1 @@`, ...body].join("\n");
}

function resolvePatchPath(cwd: string, patchPath: string): string {
	return path.resolve(cwd, patchPath);
}

function toRelative(cwd: string, filePath: string): string {
	return path.relative(cwd, filePath).replaceAll("\\", "/");
}

async function readTextFile(filePath: string): Promise<TextFile> {
	const content = await readFile(filePath, "utf8");
	return splitBom(content);
}

async function planChanges(hunks: Hunk[], cwd: string): Promise<{ fileChanges: FileChange[]; totalDiff: string }> {
	const fileChanges: FileChange[] = [];
	const states = new Map<string, PlannedState>();
	let totalDiff = "";

	async function getState(filePath: string): Promise<PlannedState> {
		const cached = states.get(filePath);
		if (cached) return cached;

		try {
			const source = await readTextFile(filePath);
			const state: PlannedState = { filePath, text: source.text, bom: source.bom, exists: true };
			states.set(filePath, state);
			return state;
		} catch {
			const state: PlannedState = { filePath, text: "", bom: false, exists: false };
			states.set(filePath, state);
			return state;
		}
	}

	function setState(state: PlannedState) {
		states.set(state.filePath, state);
	}

	for (const hunk of hunks) {
		const filePath = resolvePatchPath(cwd, hunk.path);

		switch (hunk.type) {
			case "add": {
				const state = await getState(filePath);
				if (state.exists) throw new Error(`apply_patch verification failed: File already exists: ${filePath}`);

				const oldContent = state.text;
				const newContent = hunk.contents.length === 0 || hunk.contents.endsWith("\n") ? hunk.contents : `${hunk.contents}\n`;
				const next = splitBom(newContent);
				const diff = createTwoFilesPatch(filePath, oldContent, next.text);
				const { additions, deletions } = countChanges(oldContent, next.text);
				fileChanges.push({ filePath, oldContent, newContent: next.text, type: "add", diff, additions, deletions, bom: next.bom });
				setState({ filePath, text: next.text, bom: next.bom, exists: true });
				totalDiff += diff + "\n";
				break;
			}

			case "update": {
				const state = await getState(filePath);
				if (!state.exists) {
					throw new Error(`apply_patch verification failed: Failed to read file to update: ${filePath}`);
				}
				const source: TextFile = { text: state.text, bom: state.bom };

				let fileUpdate: { text: string; bom: boolean };
				try {
					fileUpdate = deriveNewContentsFromChunks(filePath, source, hunk.chunks);
				} catch (error) {
					throw new Error(`apply_patch verification failed: ${error}`);
				}

				const movePath = hunk.movePath ? resolvePatchPath(cwd, hunk.movePath) : undefined;
				if (movePath) {
					const targetState = await getState(movePath);
					if (targetState.exists && movePath !== filePath) {
						throw new Error(`apply_patch verification failed: Move target already exists: ${movePath}`);
					}
				}
				const diff = createTwoFilesPatch(filePath, source.text, fileUpdate.text);
				const { additions, deletions } = countChanges(source.text, fileUpdate.text);
				fileChanges.push({
					filePath,
					oldContent: source.text,
					newContent: fileUpdate.text,
					type: hunk.movePath ? "move" : "update",
					movePath,
					diff,
					additions,
					deletions,
					bom: fileUpdate.bom,
				});
				if (movePath) {
					setState({ filePath, text: "", bom: false, exists: false });
					setState({ filePath: movePath, text: fileUpdate.text, bom: fileUpdate.bom, exists: true });
				} else {
					setState({ filePath, text: fileUpdate.text, bom: fileUpdate.bom, exists: true });
				}
				totalDiff += diff + "\n";
				break;
			}

			case "delete": {
				const source = await getState(filePath);
				if (!source.exists) throw new Error(`apply_patch verification failed: File does not exist: ${filePath}`);
				const diff = createTwoFilesPatch(filePath, source.text, "");
				fileChanges.push({
					filePath,
					oldContent: source.text,
					newContent: "",
					type: "delete",
					diff,
					additions: 0,
					deletions: source.text.split("\n").length,
					bom: source.bom,
				});
				setState({ filePath, text: "", bom: false, exists: false });
				totalDiff += diff + "\n";
				break;
			}
		}
	}

	return { fileChanges, totalDiff };
}

/**
 * Writes through a temporary file in the same directory so a failed write cannot leave a truncated
 * file behind. An existing symlink is resolved first, otherwise the rename would replace the link.
 */
async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
	const target = await realpath(filePath).catch(() => filePath);
	await mkdir(path.dirname(target), { recursive: true });

	const tempPath = path.join(
		path.dirname(target),
		`.${path.basename(target)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
	);

	try {
		await writeFile(tempPath, contents, "utf8");
		await rename(tempPath, target);
	} catch (error) {
		await rm(tempPath, { force: true });
		throw error;
	}
}

async function applyChanges(fileChanges: FileChange[]): Promise<void> {
	for (const change of fileChanges) {
		switch (change.type) {
			case "add":
			case "update":
				await writeFileAtomic(change.filePath, joinBom(change.newContent, change.bom));
				break;

			case "move":
				if (!change.movePath) break;
				await writeFileAtomic(change.movePath, joinBom(change.newContent, change.bom));
				await rm(change.filePath, { force: true });
				break;

			case "delete":
				await rm(change.filePath);
				break;
		}
	}
}

const MAX_DRY_RUN_DIFF_CHARS = 8000;

function formatDryRunDiff(totalDiff: string): string {
	const trimmed = totalDiff.trim();
	if (!trimmed) return "";
	if (trimmed.length <= MAX_DRY_RUN_DIFF_CHARS) return trimmed;
	return `${trimmed.slice(0, MAX_DRY_RUN_DIFF_CHARS)}\n[diff truncated]`;
}

export default function applyPatchExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "apply_patch",
		label: "Apply Patch",
		description: DESCRIPTION,
		promptSnippet: "Apply a structured patch to workspace files.",
		promptGuidelines: [
			"Use the apply_patch tool to edit files.",
			"apply_patch patches must include *** Begin Patch and *** End Patch markers.",
			"apply_patch operations must use *** Add File:, *** Delete File:, or *** Update File: headers.",
			"apply_patch new file content lines must be prefixed with +.",
			"apply_patch paths may be relative to the current workspace or absolute. Relative paths are resolved against the current workspace and may include '..'.",
			"Pass dryRun to apply_patch to validate a patch and preview its diff before writing.",
		],
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: false,
		},
		parameters: Parameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("aborted");
			if (!params.patchText) throw new Error("patchText is required");

			let hunks: Hunk[];
			try {
				({ hunks } = parsePatch(params.patchText));
			} catch (error) {
				throw new Error(`apply_patch verification failed: ${error}`);
			}

			if (hunks.length === 0) {
				const normalized = params.patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
				if (normalized === "*** Begin Patch\n*** End Patch") throw new Error("patch rejected: empty patch");
				throw new Error("apply_patch verification failed: no hunks found");
			}

			const dryRun = params.dryRun === true;
			const { fileChanges, totalDiff } = await planChanges(hunks, ctx.cwd);
			const files = fileChanges.map((change) => ({
				filePath: change.filePath,
				relativePath: toRelative(ctx.cwd, change.movePath ?? change.filePath),
				type: change.type,
				patch: change.diff,
				additions: change.additions,
				deletions: change.deletions,
				movePath: change.movePath,
			}));

			// Disabled for now: pi does not yet expose a first-class tool permission gate equivalent to
			// OpenCode's edit permission system. Using ctx.ui.confirm() here causes every apply_patch
			// call to show a noisy generic "extension request" dialog, which is slower and not 1:1
			// with the future centralized tool-permission mechanism. Re-enable or replace this block
			// when pi gets a proper edit/apply_patch permission manager.
			// if (ctx.hasUI) {
			// 	const ok = await ctx.ui.confirm(
			// 		"Apply patch?",
			// 		`Files:\n${files.map((file) => `${file.type.toUpperCase()} ${file.relativePath}`).join("\n")}\n\n${totalDiff}`,
			// 	);
			// 	if (!ok) throw new Error("apply_patch cancelled by user");
			// }

			if (!dryRun) await applyChanges(fileChanges);

			const summaryLines = fileChanges.map((change) => {
				if (change.type === "add") return `A ${toRelative(ctx.cwd, change.filePath)}`;
				if (change.type === "delete") return `D ${toRelative(ctx.cwd, change.filePath)}`;
				return `M ${toRelative(ctx.cwd, change.movePath ?? change.filePath)}`;
			});

			const header = dryRun
				? "Dry run: no files were written. The patch would update:"
				: "Success. Updated the following files:";
			let output = `${header}\n${summaryLines.join("\n")}`;
			if (dryRun) {
				const diff = formatDryRunDiff(totalDiff);
				if (diff) output += `\n\n${diff}`;
			}

			return {
				content: [{ type: "text", text: output }],
				details: {
					diff: totalDiff,
					files,
					diagnostics: {},
					dryRun,
				},
			};
		},
	});
}
