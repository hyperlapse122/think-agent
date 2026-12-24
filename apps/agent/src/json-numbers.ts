const jsonStringOrNumber = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;

function decimalValue(token: string): string {
	const negative = token.startsWith("-");
	const [mantissa, exponent = "0"] = (negative ? token.slice(1) : token).toLowerCase().split("e");
	const [whole, fraction = ""] = mantissa.split(".");
	const digits = (whole + fraction).replace(/^0+/u, "");
	if (!digits) {
		return "0";
	}
	const significant = digits.replace(/(?<=[1-9])0+$/u, "");
	const power = Number(exponent) - fraction.length + digits.length - significant.length;
	return `${negative ? "-" : ""}${significant}e${power}`;
}

export function hasLosslessNumbers(text: string): boolean {
	// JSON.parse has checked the syntax. Skip whole strings, including escaped quotes.
	for (const [token] of text.matchAll(jsonStringOrNumber)) {
		if (token.startsWith('"')) {
			continue;
		}
		const number = Number(token);
		if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
			return false;
		}
		const serialized = String(number);
		if (token !== serialized && decimalValue(token) !== decimalValue(serialized)) {
			return false;
		}
	}
	return true;
}
