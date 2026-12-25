import { routeOwnerMessage } from "@h82/channels";
import { expect, it } from "vite-plus/test";

const owner = { provider: "telegram", sender: "42" };
const input = {
	provider: "telegram",
	direct: true,
	sender: "42",
	caption: "read https://example.org/a?x=1",
};

it("routes private owner captions to the existing session", () => {
	expect(routeOwnerMessage(input, owner)).toEqual({
		session: "main",
		urls: ["https://example.org/a?x=1"],
	});
});

it("denies a matching sender ID from a foreign or missing provider", () => {
	expect(routeOwnerMessage({ ...input, provider: "fake" }, owner)).toBeUndefined();
	expect(routeOwnerMessage({ ...input, provider: undefined }, owner)).toBeUndefined();
	expect(routeOwnerMessage({ ...input, provider: "" }, { ...owner, provider: "" })).toBeUndefined();
	expect(
		routeOwnerMessage({ ...input, provider: " " }, { ...owner, provider: " " }),
	).toBeUndefined();
	expect(routeOwnerMessage(input, { ...owner, provider: undefined })).toBeUndefined();
});

it("denies the former unscoped call even when the sender ID matches", () => {
	// @ts-expect-error An untyped caller can still pass the old unscoped owner ID.
	const route = routeOwnerMessage({ direct: true, sender: "42" }, "42");
	expect(route).toBeUndefined();
});

it("requires a private chat and a configured, matching owner ID", () => {
	expect(routeOwnerMessage({ ...input, direct: false }, owner)).toBeUndefined();
	expect(routeOwnerMessage({ ...input, sender: "43" }, owner)).toBeUndefined();
	expect(routeOwnerMessage({ ...input, sender: undefined }, owner)).toBeUndefined();
	expect(routeOwnerMessage(input, undefined)).toBeUndefined();
	expect(routeOwnerMessage(input, { ...owner, sender: undefined })).toBeUndefined();
	expect(routeOwnerMessage({ ...input, sender: "" }, { ...owner, sender: "" })).toBeUndefined();
	expect(routeOwnerMessage({ ...input, sender: " " }, { ...owner, sender: " " })).toBeUndefined();
});
