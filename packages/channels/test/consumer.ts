import { routeOwnerMessage } from "@h82/channels";
// @ts-expect-error Internal files are not exported.
import type {} from "@h82/channels/src/index.ts";

function expect(actual: unknown, expected: unknown) {
	const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (left !== right) {
		throw new Error("Expected " + right + ", got " + left);
	}
}

const owner = { provider: "telegram", sender: "1" };
const message = { ...owner, direct: true };

expect(routeOwnerMessage({ ...message, caption: "see https://example.com/a" }, owner), {
	session: "main",
	urls: ["https://example.com/a"],
});
expect(routeOwnerMessage({ ...message, direct: false }, owner), undefined);
expect(routeOwnerMessage({ ...message, sender: "2" }, owner), undefined);
expect(routeOwnerMessage({ ...message, provider: "fake" }, owner), undefined);
