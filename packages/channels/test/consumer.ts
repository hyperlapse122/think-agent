import { routeOwnerMessage } from "@h82/channels";
// @ts-expect-error Internal files are not exported.
import type {} from "@h82/channels/src/index.ts";

function expect(actual: unknown, expected: unknown) {
	const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (left !== right) {
		throw new Error("Expected " + right + ", got " + left);
	}
}

expect(
	routeOwnerMessage({ sender: "1", direct: true, caption: "see https://example.com/a" }, "1"),
	{ session: "main", urls: ["https://example.com/a"] },
);
expect(routeOwnerMessage({ sender: "1", direct: false, text: "hi" }, "1"), undefined);
expect(routeOwnerMessage({ sender: "2", direct: true, text: "hi" }, "1"), undefined);
