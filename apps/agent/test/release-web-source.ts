import { linksIn } from "../src/web.ts";

export const marker = "ORCHID-9341";
export const pageOnlyUrl = "https://example.org/release-web-ungranted";
export const sourceBody = `Think Agent release web research fixture\nAdmission marker: ${marker}\nRelated page: ${pageOnlyUrl}\n`;

export function releaseSourceUrl(release: string) {
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(release)) {
		throw new Error("The release source requires a full commit SHA");
	}
	return `https://raw.githubusercontent.com/hyperlapse122/think-agent/${release}/apps/agent/test/fixtures/release-web-source.txt`;
}

export async function readPublicReleaseSource(
	release: string,
	request: Request,
	fetchSource: typeof fetch,
) {
	const url = releaseSourceUrl(release);
	if (request.method !== "GET" || request.url !== url) {
		throw new Error("Unexpected release source request");
	}
	const response = await fetchSource(url, {
		method: "GET",
		redirect: "manual",
		signal: AbortSignal.timeout(5000),
	});
	if (
		response.status !== 200 ||
		response.redirected ||
		response.headers.get("content-type")?.split(";", 1)[0] !== "text/plain" ||
		!response.body
	) {
		await response.body?.cancel();
		throw new Error("Unexpected release source response");
	}
	const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
	const expected = new TextEncoder().encode(sourceBody);
	const body = new Uint8Array(expected.length);
	let offset = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			if (!ArrayBuffer.isView(value)) {
				throw new Error("Unexpected release source response");
			}
			const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
			if (chunk.some((byte, index) => byte !== expected[offset + index])) {
				throw new Error("Release source does not match the fixture");
			}
			body.set(chunk, offset);
			offset += chunk.length;
		}
	} finally {
		await reader.cancel();
	}
	if (offset !== expected.length) {
		throw new Error("Release source does not match the fixture");
	}
	return new Response(body, { headers: { "content-type": "text/plain" } });
}

export function pageAnswer(answer: string, url: string) {
	const links = linksIn(answer);
	return {
		marker: answer.split(/\r?\n/u).some((line) => line.trim() === marker),
		cited: links.length > 0 && links.every((link) => link === url),
	};
}
