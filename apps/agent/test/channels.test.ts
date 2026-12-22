import { routeOwnerMessage } from "@h82/channels";
import { expect, it } from "vite-plus/test";

it("routes private owner captions to the existing session", () => {
	const input = { direct: true, sender: "42", caption: "read https://example.org/a?x=1" };
	expect(routeOwnerMessage(input, "42")).toEqual({
		session: "main",
		urls: ["https://example.org/a?x=1"],
	});
	expect(routeOwnerMessage({ ...input, direct: false }, "42")).toBeUndefined();
	expect(routeOwnerMessage(input, "43")).toBeUndefined();
	expect(routeOwnerMessage({ direct: true }, "undefined")).toBeUndefined();
});
