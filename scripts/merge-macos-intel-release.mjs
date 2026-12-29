#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	existsSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ELECTROBUN_INDEX = "electrobun-artifacts.json";
const HUTCH_INDEX = "hutch-artifacts.json";
const PLATFORM_KEY = "macos-x64";
const EXPECTED_PLATFORMS = [
	"linux-arm64",
	"linux-x64",
	"macos-arm64",
	"macos-x64",
	"windows-arm64",
	"windows-x64",
];
const REQUIRED_EXISTING_PLATFORMS = EXPECTED_PLATFORMS.filter(
	(key) => key !== PLATFORM_KEY,
);
const STRICT_SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function fail(message) {
	throw new Error(`macOS Intel release merge: ${message}`);
}

function object(value, label) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		fail(`${label} must be an object`);
	}
	return value;
}

function positiveInteger(value, label) {
	if (!Number.isSafeInteger(value) || value < 1) {
		fail(`${label} must be a positive integer`);
	}
	return value;
}

function exactVersion(value, label) {
	if (typeof value !== "string" || !STRICT_SEMVER.test(value)) {
		fail(`${label} must be exact SemVer`);
	}
	return value;
}

function parseJson(path, label) {
	try {
		return object(JSON.parse(readFileSync(path, "utf8")), label);
	} catch (error) {
		if (error.message.startsWith("macOS Intel release merge:")) throw error;
		fail(`${label} is not valid JSON: ${error.message}`);
	}
}

function assertSame(actual, expected, label) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		fail(`${label} does not match ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
}

function validateAbi(abi, label) {
	const value = object(abi, label);
	const core = object(value.core, `${label}.core`);
	const sdk = object(value.sdk, `${label}.sdk`);
	if (core.name !== "electrobun-core" || sdk.name !== "electrobun-sdk") {
		fail(`${label} names are invalid`);
	}
	positiveInteger(core.version, `${label}.core.version`);
	positiveInteger(sdk.version, `${label}.sdk.version`);
	return {
		core: { name: core.name, version: core.version },
		sdk: { name: sdk.name, version: sdk.version },
	};
}

function digest(path) {
	return new Promise((resolveDigest, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(path);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolveDigest(hash.digest("hex")));
	});
}

async function descriptor(path, filename, releaseUrl) {
	if (!existsSync(path)) fail(`missing ${basename(path)}`);
	const size = positiveInteger(statSync(path).size, `${filename} size`);
	return {
		url: `${releaseUrl}/${filename}`,
		size,
		sha256: await digest(path),
	};
}

function readNativeDevkitManifest(coreArchive) {
	let contents;
	try {
		contents = execFileSync("tar", ["-xOzf", coreArchive, "native-devkit.json"], {
			encoding: "utf8",
			maxBuffer: 1024 * 1024,
		});
	} catch (error) {
		fail(`${basename(coreArchive)} does not contain a readable root native-devkit.json: ${error.message}`);
	}
	try {
		return object(JSON.parse(contents), "native-devkit.json");
	} catch (error) {
		if (error.message.startsWith("macOS Intel release merge:")) throw error;
		fail(`${basename(coreArchive)} has invalid native-devkit.json: ${error.message}`);
	}
}

function validateProductIndex(index, version, label) {
	if (index.schemaVersion !== 1) fail(`${label} schemaVersion is unsupported`);
	const product = object(index.product, `${label} product`);
	if (product.name !== "electrobun" || product.version !== version) {
		fail(`${label} product identity does not match ${version}`);
	}
	const devkit = object(index.devkit, `${label} devkit`);
	if (devkit.manifest !== "native-devkit.json" || devkit.schemaVersion !== 1) {
		fail(`${label} devkit identity is invalid`);
	}
	const abi = validateAbi(index.abi, `${label} abi`);
	const platforms = object(index.platforms, `${label} platforms`);
	const keys = Object.keys(platforms);
	if (!REQUIRED_EXISTING_PLATFORMS.every((key) => keys.includes(key))) {
		fail(`${label} platforms are missing one of ${REQUIRED_EXISTING_PLATFORMS.join(", ")}`);
	}
	const unexpected = keys.filter((key) => !EXPECTED_PLATFORMS.includes(key));
	if (unexpected.length > 0) {
		fail(`${label} contains unexpected platforms: ${unexpected.join(", ")}`);
	}
	return { abi, platforms };
}

function validateHutchIndex(index, version, label, { requireAllPlatforms }) {
	if (index.schemaVersion !== 1) fail(`${label} schemaVersion is unsupported`);
	const product = object(index.product, `${label} product`);
	if (product.name !== "electrobun" || product.version !== version) {
		fail(`${label} product identity does not match ${version}`);
	}
	const hutchVersion = exactVersion(
		object(index.hutch, `${label} hutch`).version,
		`${label} hutch.version`,
	);
	const platforms = object(index.platforms, `${label} platforms`);
	const keys = Object.keys(platforms);
	if (requireAllPlatforms) {
		assertSame([...keys].sort(), EXPECTED_PLATFORMS, `${label} platforms`);
	} else {
		if (!REQUIRED_EXISTING_PLATFORMS.every((key) => keys.includes(key))) {
			fail(`${label} platforms are missing one of ${REQUIRED_EXISTING_PLATFORMS.join(", ")}`);
		}
		const unexpected = keys.filter((key) => !EXPECTED_PLATFORMS.includes(key));
		if (unexpected.length > 0) {
			fail(`${label} contains unexpected platforms: ${unexpected.join(", ")}`);
		}
	}
	return { hutchVersion, platforms };
}

async function mergeAssets(options) {
	const tag = options.tag;
	if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(tag)) {
		fail(`invalid release tag ${JSON.stringify(tag)}`);
	}
	if (!/^[0-9A-Za-z_.-]+\/[0-9A-Za-z_.-]+$/.test(options.repository ?? "")) {
		fail(`invalid repository ${JSON.stringify(options.repository)}`);
	}
	const version = exactVersion(tag.slice(1), "release version");
	const releaseUrl = `https://github.com/${options.repository}/releases/download/${tag}`;

	const existingProductIndexPath = join(options.existingRoot, ELECTROBUN_INDEX);
	const existingHutchIndexPath = join(options.existingRoot, HUTCH_INDEX);
	const stagedHutchIndexPath = join(options.artifactsRoot, "hutch", HUTCH_INDEX);
	const existingProduct = parseJson(existingProductIndexPath, ELECTROBUN_INDEX);
	const existingHutch = parseJson(existingHutchIndexPath, HUTCH_INDEX);
	const stagedHutch = parseJson(stagedHutchIndexPath, `${HUTCH_INDEX} (staged)`);

	const productState = validateProductIndex(existingProduct, version, ELECTROBUN_INDEX);
	const existingHutchState = validateHutchIndex(
		existingHutch,
		version,
		`existing ${HUTCH_INDEX}`,
		{ requireAllPlatforms: false },
	);
	const stagedHutchState = validateHutchIndex(
		stagedHutch,
		version,
		`staged ${HUTCH_INDEX}`,
		{ requireAllPlatforms: true },
	);
	if (existingHutchState.hutchVersion !== stagedHutchState.hutchVersion) {
		fail(
			`existing ${HUTCH_INDEX} hutch version ${existingHutchState.hutchVersion} does not match staged ${stagedHutchState.hutchVersion}`,
		);
	}
	for (const key of REQUIRED_EXISTING_PLATFORMS) {
		assertSame(
			existingHutchState.platforms[key],
			stagedHutchState.platforms[key],
			`existing ${HUTCH_INDEX} ${key}`,
		);
	}

	const coreArchive = join(options.artifactsRoot, "electrobun-core-darwin-x64.tar.gz");
	const cefArchive = join(options.artifactsRoot, "electrobun-cef-darwin-x64.tar.gz");
	const hutchArchive = join(
		options.artifactsRoot,
		"hutch",
		"electrobun-hutch-macos-x64.tar.gz",
	);

	const manifest = readNativeDevkitManifest(coreArchive);
	if (manifest.schemaVersion !== 1) fail("native-devkit.json schemaVersion must be 1");
	const manifestProduct = object(manifest.product, "native-devkit.json product");
	if (manifestProduct.name !== "electrobun" || manifestProduct.version !== version) {
		fail(
			`native-devkit.json product ${JSON.stringify(manifestProduct)} does not match ${version}`,
		);
	}
	const manifestTarget = object(manifest.target, "native-devkit.json target");
	assertSame(
		{ os: manifestTarget.os, arch: manifestTarget.arch },
		{ os: "macos", arch: "x64" },
		"native-devkit.json target",
	);
	const manifestAbi = validateAbi(manifest.abi, "native-devkit.json abi");
	assertSame(manifestAbi, productState.abi, "native-devkit.json abi");

	const core = await descriptor(coreArchive, basename(coreArchive), releaseUrl);
	const cef = await descriptor(cefArchive, basename(cefArchive), releaseUrl);

	const hutchEntry = object(
		stagedHutchState.platforms[PLATFORM_KEY],
		`${HUTCH_INDEX} ${PLATFORM_KEY}`,
	);
	const stagedHutchArchive = object(hutchEntry.archive, `${HUTCH_INDEX} ${PLATFORM_KEY} archive`);
	const expectedHutchFilename = "electrobun-hutch-macos-x64.tar.gz";
	if (stagedHutchArchive.url !== `${releaseUrl}/${expectedHutchFilename}`) {
		fail(`${HUTCH_INDEX} ${PLATFORM_KEY} archive URL is invalid`);
	}
	const actualHutch = await descriptor(hutchArchive, expectedHutchFilename, releaseUrl);
	assertSame(
		{
			url: stagedHutchArchive.url,
			size: stagedHutchArchive.size,
			sha256: stagedHutchArchive.sha256,
		},
		actualHutch,
		`${HUTCH_INDEX} ${PLATFORM_KEY} archive`,
	);

	const platforms = {};
	for (const key of EXPECTED_PLATFORMS) {
		platforms[key] =
			key === PLATFORM_KEY
				? {
						target: { os: "macos", arch: "x64" },
						core,
						cef,
					}
				: productState.platforms[key];
	}
	const mergedProduct = { ...existingProduct, platforms };
	const mergedHutch = { ...stagedHutch };

	writeFileSync(
		join(options.artifactsRoot, ELECTROBUN_INDEX),
		`${JSON.stringify(mergedProduct, null, "\t")}\n`,
		"utf8",
	);
	writeFileSync(
		join(options.artifactsRoot, HUTCH_INDEX),
		`${JSON.stringify(mergedHutch, null, "\t")}\n`,
		"utf8",
	);
	console.log(
		`Merged ${PLATFORM_KEY} into ${ELECTROBUN_INDEX} and ${HUTCH_INDEX} for ${tag}`,
	);
}

function parseArguments(argv) {
	const options = {};
	for (let index = 0; index < argv.length; index += 2) {
		const flag = argv[index];
		const value = argv[index + 1];
		if (!flag?.startsWith("--") || value === undefined) fail("invalid arguments");
		if (flag === "--artifacts") options.artifactsRoot = value;
		else if (flag === "--existing") options.existingRoot = value;
		else if (flag === "--repository") options.repository = value;
		else if (flag === "--tag") options.tag = value;
		else fail(`unknown argument ${flag}`);
	}
	for (const name of ["artifactsRoot", "existingRoot", "repository", "tag"]) {
		if (!options[name]) fail(`missing --${name === "artifactsRoot" ? "artifacts" : name === "existingRoot" ? "existing" : name}`);
	}
	options.artifactsRoot = resolve(options.artifactsRoot);
	options.existingRoot = resolve(options.existingRoot);
	return options;
}

const isMain =
	process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	try {
		await mergeAssets(parseArguments(process.argv.slice(2)));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
